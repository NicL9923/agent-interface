import Foundation

/// Subscription limits and credits for the provider accounts the household's assistants run on.
/// Mirrors `src/shared/account-usage.ts`; the wording and the cutoffs must stay the same as the web's.

/// One allowance, such as a 5-hour session or a weekly limit.
struct UsageWindow: Decodable, Equatable {
  /// `model`: the limit stops one model family (Opus week), never the whole account.
  enum Scope: String, Decodable { case account, model }
  var label: String
  /// 0 to 100, or nil when the provider did not say.
  var usedPercent: Double?
  var resetsAt: String?
  var detail: String?
  var scope: Scope
  init(label: String, usedPercent: Double?, resetsAt: String? = nil, detail: String? = nil, scope: Scope) {
    self.label = label; self.usedPercent = usedPercent; self.resetsAt = resetsAt; self.detail = detail; self.scope = scope
  }
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    label = try values.decode(String.self, forKey: .label)
    usedPercent = try values.decodeIfPresent(Double.self, forKey: .usedPercent)
    resetsAt = try values.decodeIfPresent(String.self, forKey: .resetsAt)
    detail = try values.decodeIfPresent(String.self, forKey: .detail)
    // A scope this app does not know stops at most part of the account, so it is never an alarm for all of it.
    scope = (try? values.decode(Scope.self, forKey: .scope)) ?? .model
  }
  private enum CodingKeys: String, CodingKey { case label, usedPercent, resetsAt, detail, scope }
}

/// An account as the app shows it: what the server reports, and the visible assistants that use it.
struct UsageAccount: Decodable, Equatable, Identifiable {
  var key: String
  var provider: String
  var plan: String?
  var title: String
  var fetchedAt: String
  var windows: [UsageWindow]
  var details: [String]
  var unavailableReason: String?
  var botIds: [String]
  /// Every assistant listed uses it only after its main provider fails.
  var fallbackOnly: Bool
  var id: String { key }
}

struct UsageOverview: Decodable, Equatable {
  var accounts: [UsageAccount]
  /// Assistants whose accounts could not be listed.
  var unavailableBots: [String]
  /// True while the server answers from its last kept read and asks the providers again; reading again shortly gets the new one.
  var refreshing: Bool? = nil
}

enum AccountUsage {
  /// The most-used limit that stops the whole account, else any limit; nil when none reports a percentage.
  static func tightestWindow(_ account: UsageAccount) -> UsageWindow? {
    let known = account.windows.filter { $0.usedPercent != nil }
    let pool = known.contains { $0.scope == .account } ? known.filter { $0.scope == .account } : known
    // On a tie the earlier window stays, as on the web.
    var worst: UsageWindow?
    for window in pool where window.usedPercent! > (worst?.usedPercent ?? -.infinity) { worst = window }
    return worst
  }

  enum Level: Equatable { case ok, warn, alarm }
  /// Bars warn at half used and alarm at 80% used.
  static func level(_ usedPercent: Double) -> Level { usedPercent >= 80 ? .alarm : usedPercent >= 50 ? .warn : .ok }

  private static let names: [String: String] = ["openai-codex": "ChatGPT", "openai": "OpenAI", "anthropic": "Claude", "openrouter": "OpenRouter",
    "nous": "Nous Portal", "opencode-zen": "OpenCode Zen", "google": "Gemini", "gemini": "Gemini", "antigravity": "Antigravity", "xai": "Grok"]
  /// The account's name as people know it: ChatGPT for `openai-codex` sign-in, else the slug in words.
  static func name(_ provider: String) -> String {
    names[provider] ?? provider.split(whereSeparator: { $0 == "-" || $0 == "_" })
      .map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
  }

  /// "Resets in 3 hr 20 min" within a day, else the weekday and time it resets.
  static func resetPhrase(_ resetsAt: String, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current) -> String {
    guard let at = ServerDate.parse(resetsAt) else { return "" }
    let minutes = Int((at.timeIntervalSince(now) / 60).rounded(.up))
    if minutes <= 0 { return "Resets any moment" }
    if minutes < 60 { return "Resets in \(minutes) min" }
    if minutes < 24 * 60 { return "Resets in \(minutes / 60) hr" + (minutes % 60 != 0 ? " \(minutes % 60) min" : "") }
    let formatter = DateFormatter()
    formatter.locale = locale; formatter.timeZone = timeZone
    formatter.setLocalizedDateFormatFromTemplate("EEE jmm")
    return "Resets " + formatter.string(from: at)
  }

  /// Reset countdown and/or provider detail joined with " · ", matching `UsagePanel.tsx`.
  static func windowSubtitle(resetsAt: String?, detail: String?, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current) -> String? {
    let reset = resetsAt.map { resetPhrase($0, now: now, locale: locale, timeZone: timeZone) } ?? ""
    let trimmedDetail = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let parts = [reset, trimmedDetail].filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// One line for the profile menu: the account closest to a limit, or nil when nothing reports one.
  static func summary(_ accounts: [UsageAccount]) -> String? {
    var top: (account: UsageAccount, window: UsageWindow)?
    for account in accounts {
      // Strictly greater, so an earlier account wins a tie, as in the web's stable sort.
      if let window = tightestWindow(account), window.usedPercent! > (top?.window.usedPercent ?? -.infinity) { top = (account, window) }
    }
    guard let top else { return nil }
    return "\(name(top.account.provider)) · \(Int(top.window.usedPercent!.rounded()))% of \(top.window.label.lowercased())"
  }

  private static func plural(_ count: Int, _ word: String) -> String { "\(count) \(word)\(count == 1 ? "" : "s")" }

  /// The assistants that use an account, by name. An id the household no longer lists is skipped.
  static func assistantNames(_ account: UsageAccount, bots: [Bot]) -> [String] {
    account.botIds.compactMap { id in bots.first { $0.id == id }?.name }
  }
  /// When the newest of the accounts was read, which is what "Updated" says.
  static func newestFetch(_ accounts: [UsageAccount]) -> Date? {
    accounts.compactMap { ServerDate.parse($0.fetchedAt) }.max()
  }
  static func countPhrase(_ count: Int, _ word: String) -> String { plural(count, word) }
}
