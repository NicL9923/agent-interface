import Foundation

/// The catalog rules that mirror the web selector, kept apart from the views so they can be tested.
/// What the catalog shows for one search and provider filter, worked out once per render: each
/// provider's matching models, the sections left to show, and the favorites among them.
struct ModelCatalogFilter {
  typealias FavoriteRow = (choice: ModelChoice, provider: ModelProviderInfo, model: ModelInfo)
  private(set) var visibleProviders: [ModelProviderInfo] = []
  private(set) var favoriteRows: [FavoriteRow] = []
  private var matches: [String: [ModelInfo]] = [:]
  /// Each provider's models that never fold: its favorites and the selected model.
  private var pinned: [String: Set<String>] = [:]
  /// Precomputed older model IDs per provider section, when supplied by the catalog owner.
  private var olderByProvider: [String: Set<String>]?
  /// Whether a search is narrowing the catalog, which lists every match flat, with nothing folded.
  private(set) var searching = false

  init(providers: [ModelProviderInfo], query: String, filter: String, favorites: [ModelChoice], currentHarness: String?,
    selection: ModelChoice? = nil, olderByProvider: [String: Set<String>]? = nil) {
    self.olderByProvider = olderByProvider
    let terms = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    searching = !terms.isEmpty
    for provider in providers {
      matches[provider.sectionKey] = Self.filtered(provider, terms: terms)
      var kept = Set(favorites.filter { provider.matches($0, fallbackHarness: $0.harness == nil ? currentHarness : nil) }.map(\.model))
      if let selection, !selection.model.isEmpty, provider.matches(selection, fallbackHarness: currentHarness) {
        kept.insert(selection.model)
      }
      pinned[provider.sectionKey] = kept
    }
    visibleProviders = providers.filter { provider in
      (filter == "all" || provider.sectionKey == filter) && (terms.isEmpty || !(matches[provider.sectionKey] ?? []).isEmpty)
    }
    favoriteRows = favorites.compactMap { choice in
      guard let provider = providers.first(where: { $0.matches(choice, fallbackHarness: choice.harness == nil ? currentHarness : nil) }),
        filter == "all" || provider.sectionKey == filter,
        let model = (matches[provider.sectionKey] ?? []).first(where: { $0.id == choice.model }) else { return nil }
      return (choice, provider, model)
    }
  }
  /// The provider's models that match every search word, all of them with no search.
  func models(_ provider: ModelProviderInfo) -> [ModelInfo] { matches[provider.sectionKey] ?? provider.models }
  /// The provider's rows with its older models folded behind "Show more", as the web picker lists them.
  func fold(_ provider: ModelProviderInfo, expanded: Bool) -> ModelFold {
    if searching {
      return ModelFold(models: models(provider), older: [], pinned: pinned[provider.sectionKey] ?? [],
        searching: true, expanded: expanded)
    }
    let older = olderByProvider?[provider.sectionKey] ?? ModelLineage.older(in: provider.models)
    return ModelFold(models: models(provider), older: older, pinned: pinned[provider.sectionKey] ?? [],
      searching: false, expanded: expanded)
  }

  static func filtered(_ provider: ModelProviderInfo, terms: [String]) -> [ModelInfo] {
    guard !terms.isEmpty else { return provider.models }
    let harnessName = provider.harness.map { "\(Harness.label($0)) \($0)" } ?? ""
    let aliases = (provider.aliases ?? []).joined(separator: " ")
    let prefix = "\(harnessName) \(provider.name) \(provider.id) \(aliases)".lowercased()
    return provider.models.filter { model in
      let haystack = prefix + " " + "\(model.name) \(model.id)".lowercased()
      return terms.allSatisfy { haystack.contains($0) }
    }
  }
}

/// One provider's rows with its older models folded. Current models come first in catalog order, then the older ones,
/// right above the toggle that reveals them. A favorite or the selected model always shows, and a search lists every
/// match flat, so folding never hides a model someone is looking for.
struct ModelFold {
  private(set) var shown: [ModelInfo] = []
  /// The older models the toggle shows or hides.
  private(set) var toggleable = 0
  private(set) var expanded = false

  init(models: [ModelInfo], older: Set<String>, pinned: Set<String>, searching: Bool, expanded: Bool) {
    guard !searching else {
      shown = models
      return
    }
    let olderModels = models.filter { older.contains($0.id) }
    toggleable = olderModels.filter { !pinned.contains($0.id) }.count
    let open = expanded && toggleable > 0
    self.expanded = open
    shown = models.filter { !older.contains($0.id) } + olderModels.filter { open || pinned.contains($0.id) }
  }
  /// The folded state's count says how many models wait behind it.
  var toggleTitle: String { expanded ? "Show less" : "Show more (\(toggleable))" }
  var shownIds: [String] { shown.map(\.id) }
}

/// A model's family and version, read from its id, so a provider's older models fold behind "Show more" with no
/// flag from the server: `claude-opus-4-1` is older than `claude-opus-4-5`, and `gpt-4.1-mini` than `gpt-5-mini`.
/// Only a model whose own family has a newer version is older, so the newest of every family always shows.
enum ModelLineage {
  struct Parsed: Equatable {
    /// The id with its version replaced by `#`, such as `claude-opus-#` or `gpt-#-codex`.
    var family: String
    var version: [Int]
  }
  static func parse(_ id: String) -> Parsed? {
    var text = id.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    // A trailing snapshot date names a build, and a release channel a stage, so neither starts another family.
    text = text.replacing(/[-_@](\d{8}|\d{4}-\d{2}-\d{2})$/, with: "")
    text = text.replacing(/-(preview|exp|experimental|latest)(-[\d-]+)?$/, with: "")
    let characters = Array(text)
    guard let start = characters.firstIndex(where: \.isASCIIDigit) else { return nil }
    var version: [Int] = []
    var index = start
    var end = start
    while index < characters.count {
      var digitsEnd = index
      while digitsEnd < characters.count, characters[digitsEnd].isASCIIDigit { digitsEnd += 1 }
      guard digitsEnd > index, let value = Int(String(characters[index..<digitsEnd])) else { break }
      // After the first number, one that runs into letters is a size or variant, as `70b` in `llama-3.1-70b`.
      if !version.isEmpty, digitsEnd < characters.count, characters[digitsEnd].isLetter { break }
      version.append(value)
      end = digitsEnd
      // The version goes on only across one separator straight into more digits: `4-5`, `3.1`.
      guard digitsEnd + 1 < characters.count, [".", "-", "_"].contains(characters[digitsEnd]),
        characters[digitsEnd + 1].isASCIIDigit else { break }
      index = digitsEnd + 1
    }
    return Parsed(family: String(characters[..<start]) + "#" + String(characters[end...]), version: version)
  }
  /// Whether `lhs` is an earlier version than `rhs`, reading missing parts as zero, so `4` and `4.0` are equal.
  static func isEarlier(_ lhs: [Int], than rhs: [Int]) -> Bool {
    for index in 0..<max(lhs.count, rhs.count) {
      let left = index < lhs.count ? lhs[index] : 0, right = index < rhs.count ? rhs[index] : 0
      if left != right { return left < right }
    }
    return false
  }
  /// The ids of the models whose family has a newer version in the same list.
  static func older(in models: [ModelInfo]) -> Set<String> {
    let parsed = models.compactMap { model in parse(model.id).map { (id: model.id, lineage: $0) } }
    var newest: [String: [Int]] = [:]
    for item in parsed {
      if let current = newest[item.lineage.family], !isEarlier(current, than: item.lineage.version) { continue }
      newest[item.lineage.family] = item.lineage.version
    }
    return Set(parsed.filter { item in newest[item.lineage.family].map { isEarlier(item.lineage.version, than: $0) } ?? false }.map(\.id))
  }
}

private extension Character {
  var isASCIIDigit: Bool { isASCII && isNumber }
}

enum ModelPickerRules {
  static let favoriteLimit = 100
  /// A saved model that is older opens its provider's older models when the catalog loads.
  static func olderStartsExpanded(older: Set<String>, selectedModel: String) -> Bool {
    !selectedModel.isEmpty && older.contains(selectedModel)
  }
  static func olderStartsExpanded(models: [ModelInfo], selectedModel: String) -> Bool {
    olderStartsExpanded(older: ModelLineage.older(in: models), selectedModel: selectedModel)
  }
  static let noModelsForProvider = "No models reported. Check this provider's connection."
  static let noModelsReported = "No connected models were reported. Connect Codex, Claude, or another provider, then retry."
  static let savedModelKept = "Your saved model is kept. It was not included in the current model catalog."
  /// Refresh has nothing to refresh during a load error, where Retry is offered, or with an empty catalog.
  static func refreshVisible(error: String?, providerCount: Int) -> Bool { error == nil && providerCount > 0 }
  /// Starring is its own save, so only a pending save or a full list blocks it, not a blocked model change.
  static func starDisabled(saving: Bool, favoriteCount: Int, isFavorite: Bool) -> Bool {
    saving || favoriteCount >= favoriteLimit && !isFavorite
  }
  /// Filter pills appear when at least two providers are available and the search bar is empty.
  static func showFilterPills(providerCount: Int, query: String) -> Bool {
    providerCount >= 2 && query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  /// Resets the active provider pill to `"all"` if that provider is no longer present.
  static func effectiveFilter(active: String, providers: [ModelProviderInfo]) -> String {
    active == "all" || providers.contains(where: { $0.sectionKey == active }) ? active : "all"
  }
}
