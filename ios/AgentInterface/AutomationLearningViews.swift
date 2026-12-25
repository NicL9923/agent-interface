import SwiftUI

/// Button tasks outlive SwiftUI's `.task`. Capture this predicate before starting either kind
/// of request, so closing and reopening a sheet cannot revive an earlier response.
@MainActor @Observable final class LearningLifetime {
  private var visible = true
  private var generation = UUID()
  func appear() { visible = true }
  func disappear() { visible = false; generation = UUID() }
  var current: @MainActor () -> Bool {
    let started = generation
    return { self.visible && self.generation == started && !Task.isCancelled }
  }
}

struct LearningView: View {
  let botId: String
  @Environment(AppStore.self) private var store
  @State private var control: LearningControls
  @State private var reviewing: LearningRevision?
  @State private var historyOpen = false

  init(botId: String) {
    self.botId = botId
    _control = State(initialValue: LearningControls(botId: botId))
  }

  var body: some View {
    Form {
      LearningStatusSection(
        control: control,
        introduction: "Review changes the assistant wants to make to its memory and skills. Skills themselves are under Behavior."
      )
      if let overview = control.value {
        settingsSection(overview.settings)
        if !overview.pending.isEmpty {
          pendingSection(overview.pending)
        }
        historySection
      }
    }.householdListBackground().accessibilityIdentifier("automation.learning")
      .task { control.appear(); await control.refresh(store) }
      .readsAgainOnReconnect(after: control.value == nil ? control.error : nil) { await control.refresh(store) }
      .onDisappear { control.disappear() }
      .sheet(item: $reviewing) { proposal in
        LearningProposalReview(control: control, proposal: proposal)
      }
  }

  private func settingsSection(_ settings: LearningSettings) -> some View {
    Section {
      Toggle(
        "Auto-apply learned memory and skill updates",
        isOn: Binding(
          get: { settings.autoApply },
          set: { enabled in
            Task { _ = await control.updateSettings(store, autoApply: enabled) }
          }
        )
      )
      .disabled(control.disabled || !store.connected)
      .accessibilityIdentifier("automation.learningPolicy")
      Text("When off, new facts and skills this assistant proposes wait for your review here and in Today.")
        .font(.footnote).foregroundStyle(Palette.muted)
      if let sharePersonal = settings.sharePersonalMemory {
        Toggle(
          "Share personal facts across my personal assistants",
          isOn: Binding(
            get: { sharePersonal },
            set: { enabled in
              Task {
                _ = await control.updateSettings(
                  store, autoApply: settings.autoApply, sharePersonalMemory: enabled
                )
              }
            }
          )
        )
        .disabled(control.disabled || !store.connected)
        .accessibilityIdentifier("automation.sharePersonalMemory")
        Text("Allows your other personal assistants to read active facts this assistant learns about you.")
          .font(.footnote).foregroundStyle(Palette.muted)
      }
    } header: {
      Text("Memory & skill learning")
    }
  }

  private func pendingSection(_ pending: [LearningRevision]) -> some View {
    Section("Pending memory & skill proposals (\(pending.count))") {
      ForEach(pending) { proposal in
        Button { reviewing = proposal } label: {
          VStack(alignment: .leading, spacing: 4) {
            Text("\(proposal.targetLabel): \(proposal.name) (\(proposal.action))")
              .font(.headline).foregroundStyle(Color.primary)
            if !proposal.reason.isEmpty {
              Text(proposal.reason).font(.caption).foregroundStyle(Palette.muted)
            }
            Text("Preview change").font(.subheadline)
          }.padding(.vertical, 4)
        }
        .disabled(control.busy)
        .accessibilityIdentifier("automation.pendingSkill.\(proposal.id)")
      }
    }
  }

  private var historySection: some View {
    Section {
      DisclosureGroup("Revision history & undo", isExpanded: $historyOpen) {
        if let error = control.revisionsError {
          ErrorBanner(message: error)
        }
        if control.revisionsLoading && control.revisions == nil {
          ProgressView("Loading revision history")
        } else if let revisions = control.revisions {
          if revisions.isEmpty {
            Text("No memory or skill revisions recorded yet.").foregroundStyle(Palette.muted)
          } else {
            ForEach(revisions.prefix(20)) { rev in
              VStack(alignment: .leading, spacing: 6) {
                Text("\(rev.targetLabel) · \(rev.name) (\(rev.action))").font(.subheadline.weight(.semibold))
                HStack(spacing: 4) {
                  Text("\(rev.status) ·")
                  WhenText(value: rev.createdAt, inline: true)
                }.font(.caption).foregroundStyle(Palette.muted)
                if !rev.reason.isEmpty {
                  Text(rev.reason).font(.caption).foregroundStyle(Palette.muted)
                }
                if rev.status == "applied" && rev.undoneBy == nil {
                  Button("Undo") {
                    Task { _ = await control.undoRevision(store, revisionId: rev.id) }
                  }
                  .disabled(control.disabled || !store.connected)
                  .accessibilityIdentifier("automation.undo.\(rev.id)")
                } else if rev.undoneBy != nil {
                  Text("Undone").font(.caption).foregroundStyle(Palette.muted)
                }
              }.padding(.vertical, 4)
            }
          }
        }
      }
      .onChange(of: historyOpen) { _, open in
        if open && control.revisions == nil {
          Task { _ = await control.loadRevisions(store) }
        }
      }
    }
  }
}

/// One active skill's Markdown body, opened from Behavior's skill rows.
struct SkillReaderView: View {
  var skill: LearningSkill
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      Form {
        Section {
          Text(skill.displayTitle).font(.headline)
          if !skill.description.isEmpty {
            Text(skill.description).font(.footnote).foregroundStyle(Palette.muted)
          }
        }
        Section("Skill content") {
          LearningDocumentView(
            text: skill.bodyMarkdown.isEmpty ? "This skill has no content." : skill.bodyMarkdown
          )
        }
      }.householdListBackground().accessibilityIdentifier("automation.skillReader")
        .navigationTitle("Installed skill").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
    }
  }
}

/// Today's sheet shares the same comparison, stale checks and retry flow as assistant settings.
struct TodayLearningReview: View {
  let item: TodayLearningProposal
  let onSaved: () -> Void
  @Environment(AppStore.self) private var store
  @State private var control: LearningControls

  init(item: TodayLearningProposal, onSaved: @escaping () -> Void) {
    self.item = item
    self.onSaved = onSaved
    _control = State(initialValue: LearningControls(botId: item.botId))
  }

  var body: some View {
    LearningProposalReview(control: control, proposal: item.revision, botName: item.botName, onSaved: onSaved)
      .task { control.appear(); await control.refresh(store) }
      .readsAgainOnReconnect(after: control.value == nil ? control.error : nil) { await control.refresh(store) }
      .onDisappear { control.disappear() }
  }
}

private struct LearningProposalReview: View {
  var control: LearningControls
  var proposal: LearningRevision
  var botName: String? = nil
  var onSaved: (() -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var lifetime = LearningLifetime()

  private var available: Bool {
    control.value?.pending.contains(proposal) == true
  }
  private var disabled: Bool {
    control.disabled || !store.connected || !available
  }

  var body: some View {
    NavigationStack {
      Form {
        LearningStatusSection(control: control)
        Section {
          if let botName { Text(botName).font(.subheadline).foregroundStyle(Palette.secondaryText) }
          Text("\(proposal.targetLabel): \(proposal.name) (\(proposal.action))").font(.headline)
          if !proposal.reason.isEmpty {
            Text(proposal.reason).font(.caption).foregroundStyle(Palette.muted)
          }
          if control.value != nil && !available {
            Text("This change is no longer pending. Refresh status to check the current list.")
              .foregroundStyle(Palette.secondaryText)
          }
        }
        if let previous = proposal.previous {
          Section("Previous version") {
            LearningDocumentView(text: previous.reviewText)
          }
        }
        Section("Proposed change") {
          LearningDocumentView(text: proposal.next.reviewText)
          Button("Approve") { decide(approve: true) }
            .disabled(disabled)
            .accessibilityIdentifier("automation.approveSkill")
          Button(danger: "Reject") { decide(approve: false) }
            .disabled(disabled)
            .accessibilityIdentifier("automation.rejectSkill")
        }
      }.householdListBackground()
        .navigationTitle("Review change").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) {
            Button("Done") { dismiss() }.disabled(control.busy)
          }
        }
        .interactiveDismissDisabled(control.busy)
        .task { lifetime.appear() }
        .onDisappear { lifetime.disappear() }
    }
  }

  private func decide(approve: Bool) {
    guard !disabled else { return }
    let current = lifetime.current
    Task {
      let changed = await control.decideProposal(store, revisionId: proposal.id, approve: approve, current: current)
      guard current(), control.isCurrent(store) else { return }
      if changed { onSaved?(); dismiss() }
    }
  }
}

private struct LearningDocumentView: View {
  var text: String
  var body: some View {
    Text(verbatim: text).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
      .accessibilityIdentifier("automation.document")
  }
}
