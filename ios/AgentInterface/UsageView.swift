import SwiftUI

/// Plan limits and credits for the provider accounts the household's assistants use, as the web's Usage panel shows them.
struct UsageView: View {
  var close: (() -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var scheme
  private let clock = MinuteClock.shared
  @State private var loading = false
  @State private var error: String?
  private var overview: UsageOverview? { store.accountUsage }

  var body: some View {
    NavigationStack {
      List {
        if let error { Section { ErrorBanner(message: error) } }
        if let overview {
          if overview.accounts.isEmpty {
            Section { Text("None of your assistants uses an account that reports limits yet.").foregroundStyle(Palette.muted) }
              .accessibilityIdentifier("usage.empty")
          }
          ForEach(overview.accounts) { account in accountSection(account) }
          footer(overview)
        } else if loading {
          Section { HStack { Spacer(); ProgressView(); Spacer() } }.listRowBackground(Color.clear)
        }
      }.listSectionSpacing(18).contentMargins(.top, 12, for: .scrollContent)
        .householdListBackground().accessibilityIdentifier("usage.list")
        .viewHeader("Usage", "Plan limits and credits for the accounts your assistants use.")
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { close?() ?? dismiss() }.accessibilityIdentifier("usage.close") } }
        .task { await load(refresh: false) }
        .onChange(of: store.scope) { _, _ in dismiss() }
    }
  }

  // MARK: Accounts
  private func accountSection(_ account: UsageAccount) -> some View {
    Section {
      HStack(spacing: 10) {
        ProviderIcon(provider: account.provider, size: 20)
        VStack(alignment: .leading, spacing: 2) {
          Text(AccountUsage.name(account.provider)).font(.headline)
          if let plan = account.plan { Text(plan).font(.subheadline).foregroundStyle(Palette.muted) }
        }
        Spacer(minLength: 8)
        if account.fallbackOnly {
          Text("Fallback").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted)
            .padding(.horizontal, 8).padding(.vertical, 3).background(Palette.line.opacity(0.5), in: Capsule())
        }
      }.accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
      ForEach(Array(account.windows.enumerated()), id: \.offset) { _, window in windowRow(window) }
      ForEach(Array(account.details.enumerated()), id: \.offset) { _, line in Text(line).font(.subheadline) }
      if let reason = account.unavailableReason { Text(reason).font(.footnote).foregroundStyle(Palette.muted) }
      let names = AccountUsage.assistantNames(account, bots: store.bootstrap?.bots ?? [])
      if !names.isEmpty {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text("Used by").foregroundStyle(Palette.muted)
          Text(ListFormatter.localizedString(byJoining: names)).frame(maxWidth: .infinity, alignment: .leading)
        }.font(.footnote).accessibilityElement(children: .combine)
      }
    }.listRowBackground(Palette.raised(scheme))
  }

  private func windowRow(_ window: UsageWindow) -> some View {
    let phrase = window.resetsAt.map { AccountUsage.resetPhrase($0, now: clock.now) }.flatMap { $0.isEmpty ? nil : $0 } ?? window.detail
    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline) {
        Text(window.label).font(.subheadline.weight(.medium))
        Spacer(minLength: 8)
        Text(window.usedPercent.map { "\(Int($0.rounded()))% used" } ?? "Not reported").font(.subheadline).foregroundStyle(Palette.muted)
      }
      if let percent = window.usedPercent {
        ProgressView(value: min(max(percent, 0), 100), total: 100).tint(color(AccountUsage.level(percent))).accessibilityHidden(true)
      }
      if let phrase { Text(phrase).font(.footnote).foregroundStyle(Palette.muted) }
    }.accessibilityElement(children: .combine)
  }
  private func color(_ level: AccountUsage.Level) -> Color {
    switch level { case .ok: Palette.accent; case .warn: Palette.attention; case .alarm: Palette.danger }
  }

  // MARK: Footer
  @ViewBuilder private func footer(_ overview: UsageOverview) -> some View {
    Section {
      HStack {
        if let fetched = AccountUsage.newestFetch(overview.accounts) {
          Text("Updated \(Self.relative(fetched, now: clock.now))").font(.footnote).foregroundStyle(Palette.muted)
        }
        Spacer(minLength: 8)
        if loading { ProgressView().controlSize(.small) }
        Button("Refresh") { Task { await load(refresh: true) } }.buttonStyle(.bordered).controlSize(.small)
          .disabled(loading).accessibilityIdentifier("usage.refresh")
      }
      if !overview.unavailableBots.isEmpty {
        Text("Usage unavailable for \(AccountUsage.countPhrase(overview.unavailableBots.count, "assistant")).")
          .font(.footnote).foregroundStyle(Palette.muted).accessibilityIdentifier("usage.unavailableBots")
      }
    }.listRowBackground(Color.clear)
  }
  /// "5 minutes ago". A read a moment ahead of this device's clock is "now", not "in 3 seconds".
  static func relative(_ date: Date, now: Date, locale: Locale = .current) -> String {
    let formatter = RelativeDateTimeFormatter()
    formatter.locale = locale; formatter.unitsStyle = .full; formatter.dateTimeStyle = .named
    return formatter.localizedString(for: min(date, now), relativeTo: now)
  }

  private func load(refresh: Bool) async {
    guard !loading else { return }
    loading = true; error = nil
    defer { loading = false }
    error = await store.refreshAccountUsage(refresh: refresh)
  }
}
