import Foundation

extension AppStore {
  /// Reads the accounts' limits. `refresh` asks the server to read the providers again instead of answering from its last read.
  /// A read for an account that has since changed is dropped. Returns the error's words, or nil on success.
  @discardableResult func refreshAccountUsage(refresh: Bool = false) async -> String? {
    guard let api, let scope else { return nil }
    let generation = accountUsageGeneration
    do {
      let overview: UsageOverview = try await api.get("/usage/accounts" + (refresh ? "?refresh=1" : ""))
      if scope == self.scope, generation == accountUsageGeneration { accountUsage = overview; accountUsageReadAt = Date() }
      return nil
    } catch { return scope == self.scope ? error.localizedDescription : nil }
  }
  /// Reads the accounts again once the last read is a minute old, which the server would answer from its own read anyway.
  func refreshAccountUsageIfStale(now: Date = Date()) async {
    if let readAt = accountUsageReadAt, accountUsage != nil, now.timeIntervalSince(readAt) < 60 { return }
    await refreshAccountUsage()
  }
}
