import SwiftUI

// Memory and learning navigation section for `BotSettingsView`.
extension BotSettingsView {
  var memoryAndLearningPage: some View {
    Form {
      Section {
        pageLink(.memory, detail: "What this assistant remembers", systemImage: "brain")
        pageLink(.learning, detail: "Memory and skill changes waiting for review", systemImage: "graduationcap")
      }
    }.householdListBackground().accessibilityIdentifier("settings.memoryAndLearning")
  }

  func pageLink(_ route: SettingsRoute, detail: String, systemImage: String) -> some View {
    NavigationLink(value: route) {
      Label {
        VStack(alignment: .leading, spacing: 2) {
          Text(route.title).foregroundStyle(Color.primary)
          Text(detail).font(.subheadline).foregroundStyle(Palette.muted)
        }
      } icon: { Image(systemName: systemImage).foregroundStyle(Palette.accent) }
    }.accessibilityIdentifier("settingsPage.\(route.title.lowercased())")
  }
}
