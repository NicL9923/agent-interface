import SwiftUI

@MainActor @Observable final class HermesAutomationControls {
  let botId: String
  var value: HermesAutomationOverview?
  var loading = false
  var busy = false
  var error: String?
  var notice: String?
  var needsRefresh = false
  private var visible = true
  private var generation = UUID()
  private weak var ownerStore: AppStore?
  private weak var ownerAPI: APIClient?
  private var ownerScope: String?
  private var bound = false
  init(botId: String) { self.botId = botId }
  var path: String { "/bots/\(APIClient.component(botId))/automation" }
  var disabled: Bool { loading || busy || needsRefresh || value == nil }

  func appear() { visible = true }
  func disappear() {
    visible = false
    generation = UUID()
  }

  /// A controls instance belongs to the session that first loaded it. Never send old form
  /// values through a replacement client, even before SwiftUI removes the old view.
  func isCurrent(_ store: AppStore) -> Bool {
    visible && !Task.isCancelled && bound && ownerStore === store
      && ownerScope == store.scope && ownerAPI != nil && ownerAPI === store.api
  }

  func attempt<T>(
    _ store: AppStore, current: @escaping @MainActor () -> Bool = { true },
    _ work: @MainActor (RequestContext) async throws -> T
  ) async -> Result<T, Error>? {
    if !bound, let api = store.api {
      bound = true; ownerStore = store; ownerAPI = api; ownerScope = store.scope
    }
    let started = generation
    return await store.attempt(current: { self.isCurrent(store) && self.generation == started && current() }, work)
  }

  @discardableResult func refresh(
    _ store: AppStore, current: @escaping @MainActor () -> Bool = { true }
  ) async -> Bool {
    guard !loading else { return false }
    loading = true
    defer { loading = false }
    let outcome = await attempt(store, current: current) { context -> HermesAutomationOverview in
      let next: HermesAutomationOverview = try await context.api.get(self.path)
      guard next.botId == self.botId else {
        throw APIError(message: "The server returned another assistant's controls. Refresh status.", status: 502)
      }
      return next
    }
    switch outcome {
    case .success(let next)?:
      value = next; error = nil; needsRefresh = false
      return true
    case .failure(let error)?:
      self.error = error.localizedDescription; needsRefresh = true
    case nil: break
    }
    return false
  }

  /// Exactly one send. A failed or cancelled response can hide a successful native write.
  func change<T: Decodable & SendableMetatype, V: Encodable>(
    _ store: AppStore, _ suffix: String, _ input: V, method: String = "POST",
    current: @escaping @MainActor () -> Bool = { true }
  ) async -> T? {
    guard !disabled, isCurrent(store), current() else { return nil }
    busy = true; error = nil; notice = nil
    // Invalidate before dispatch. Cancellation must still require reconciliation before retry.
    needsRefresh = true
    defer { busy = false }
    let outcome = await attempt(store, current: current) { context -> T in
      let result: T = try await context.api.write(self.path + suffix, input, method: method)
      try context.checkCurrent()
      let refreshed = await self.refresh(store, current: context.isCurrent)
      try context.checkCurrent()
      self.notice = refreshed ? "Saved in WildBots." : "The change was saved. Refresh status before making another change."
      return result
    }
    switch outcome {
    case .success(let result)?: return result
    case .failure(let error)?:
      let status = (error as? APIError)?.status
      // Native transitions can partially succeed before a conflict. Reconcile all failures.
      needsRefresh = true
      if status == nil || status == 0 || (status ?? 0) >= 500 || error is CancellationError {
        self.error = "We couldn't confirm this change. Refresh status and review it before trying again. Nothing will be sent again automatically."
      } else {
        self.error = error.localizedDescription + " Refresh status before trying again."
      }
      return nil
    case nil: return nil
    }
  }

  func manualRefresh(_ store: AppStore) async {
    await refresh(store)
  }

  func changeOK<V: Encodable>(
    _ store: AppStore, _ suffix: String, _ input: V, method: String = "POST",
    current: @escaping @MainActor () -> Bool = { true }
  ) async -> Bool {
    let result: EmptyResponse? = await change(store, suffix, input, method: method, current: current)
    return result != nil
  }
}

struct HermesAutomationStatus: View {
  var control: HermesAutomationControls
  var introduction: String?
  @Environment(AppStore.self) private var store
  var body: some View {
    Section {
      Text("Managed by WildBots").font(.caption).foregroundStyle(Palette.muted)
      if !store.connected { Text("Connect to WildBots to make changes.").foregroundStyle(Palette.muted) }
      if let error = control.error { ErrorBanner(message: error) }
      if let notice = control.notice { Text(notice).font(.footnote).accessibilityAddTraits(.updatesFrequently) }
      if control.loading { ProgressView("Refreshing assistant controls") }
      Button("Refresh status") { Task { await control.manualRefresh(store) } }
        .disabled(control.busy || control.loading).accessibilityIdentifier("automation.refresh")
      if control.needsRefresh { Text("Refresh and review the current status before making another change.").font(.footnote) }
    } header: {
      if let introduction { Text(introduction).font(.subheadline).foregroundStyle(Palette.muted).textCase(nil) }
    }
  }
}
