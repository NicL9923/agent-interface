import SwiftUI

/// Apple Watch companion home: shows who needs you, who is working, one-tap Review / Decline / Stop
/// actions, and quick wrist dictation to queue a draft to a pinned assistant on iPhone.
struct WatchHomeView: View {
  var session: WatchSessionManager
  /// The assistant whose request is being confirmed, as it was when Decline was tapped. Held above the
  /// list, which a newer snapshot rebuilds.
  @State private var declining: WidgetSnapshot.Assistant?
  var body: some View {
    NavigationStack {
      Group {
        if let snapshot = session.snapshot, !snapshot.assistants.isEmpty {
          TimelineView(.explicit(snapshot.timelineDates(now: .now))) { context in
            List {
              let stale = snapshot.isStale(at: context.date)
              if stale {
                refreshSection(snapshot, stale: true)
                if let status = session.statusMessage { Text(status).font(.footnote) }
                Section("Drafts") {
                  ForEach(snapshot.ordered) { pinnedRow($0) }
                }
              } else {
                if let status = session.statusMessage {
                  Section {
                    Text(status).font(.footnote).foregroundStyle(.secondary)
                  }
                }
                let ordered = snapshot.ordered
                let attention = ordered.filter { $0.standing == .needsYou }
                let problems = ordered.filter { [.failed, .interrupted, .unchecked].contains($0.standing) }
                let working = ordered.filter { $0.standing == .working }
                let pinned = ordered.filter { $0.pinned && $0.standing == .quiet }
                if !attention.isEmpty {
                  Section("Needs you") {
                    ForEach(attention) { assistantRow($0, snapshot: snapshot) }
                  }
                }
                if !problems.isEmpty {
                  Section("To check") {
                    ForEach(problems) { assistantRow($0, snapshot: snapshot) }
                  }
                }
                if !working.isEmpty {
                  Section("Working") {
                    ForEach(working) { assistantRow($0, snapshot: snapshot) }
                  }
                }
                if !pinned.isEmpty {
                  Section("Pinned") {
                    ForEach(pinned) { pinnedRow($0) }
                  }
                }
                if attention.isEmpty && problems.isEmpty && working.isEmpty && pinned.isEmpty {
                  Section {
                    Label("All caught up", systemImage: "checkmark.circle.fill")
                      .foregroundStyle(.green)
                    ForEach(ordered.prefix(4)) { pinnedRow($0) }
                  }
                }
                refreshSection(snapshot, stale: false)
              }
            }
          }
          .id(snapshot.generatedAt)
        } else {
          // Scrolls, so large text is never cut off.
          ScrollView {
            VStack(spacing: 10) {
              Image(systemName: "bubble.left.and.bubble.right")
                .font(.title2)
                .foregroundStyle(.teal)
                .accessibilityHidden(true)
              Text(session.snapshot == nil ? "Open WildBots on iPhone" : "No assistants yet")
                .font(.headline)
              Text(session.snapshot == nil
                ? "Sign in on iPhone to see assistants and queue drafts from your wrist."
                : "Create an assistant on iPhone to see it here.")
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding()
          }
        }
      }
      .navigationTitle("WildBots")
      .confirmationDialog(
        "Decline “\(declining?.declinable?.title ?? "")”?",
        isPresented: Binding(get: { declining != nil }, set: { if !$0 { declining = nil } }),
        titleVisibility: .visible, presenting: declining
      ) { assistant in
        Button("Decline", role: .destructive) { session.decline(assistant) }
      }
    }
  }

  private func refreshSection(_ snapshot: WidgetSnapshot, stale: Bool) -> some View {
    Section {
      if stale {
        Label("Activity may be out of date", systemImage: "clock.badge.exclamationmark")
          .font(.footnote).foregroundStyle(.orange)
      }
      Text("Updated \(snapshot.generatedAt, style: .relative) ago")
        .font(.caption2).foregroundStyle(.secondary)
      Button { session.refresh() } label: {
        Label(session.busy ? "Refreshing…" : "Refresh", systemImage: "arrow.clockwise")
      }
      .disabled(session.busy)
    }
  }

  // Button labels set their own color: watchOS draws white on teal at 1.9:1 and red on dark red at 3.3:1.
  private func assistantRow(_ assistant: WidgetSnapshot.Assistant, snapshot: WidgetSnapshot) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      // The status drops below a name that would otherwise be cut short beside it.
      ViewThatFits(in: .horizontal) {
        HStack {
          Text(assistant.name).font(.headline).lineLimit(1)
          Spacer()
          status(assistant).lineLimit(1)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(assistant.name).font(.headline).lineLimit(2)
          status(assistant)
        }
      }
      if let request = assistant.declinable {
        Text(request.title).font(.footnote).privacySensitive()
      }
      if let preview = assistant.lastMessage, !preview.isEmpty {
        Text(preview).font(.caption2).foregroundStyle(.secondary).lineLimit(2).privacySensitive()
      }
      if assistant.needsAttention {
        // Side by side while both words fit.
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 6) { reviewButtons(assistant) }
          VStack(spacing: 6) { reviewButtons(assistant) }
        }
        .font(.caption2)
        if assistant.isWorking, let runId = assistant.runId, !runId.isEmpty {
          Button(role: .destructive) { session.stop(assistant, runId: runId) } label: { Text("Stop").foregroundStyle(.white) }
            .buttonStyle(.bordered)
            .font(.caption2)
        }
      } else if assistant.isWorking, let runId = assistant.runId, !runId.isEmpty {
        Button(role: .destructive) { session.stop(assistant, runId: runId) } label: { Text("Stop").foregroundStyle(.white) }
          .buttonStyle(.bordered)
          .font(.caption2)
      } else if assistant.standing != .quiet && assistant.standing != .working {
        Button("Open on iPhone") { session.review(assistant) }
          .buttonStyle(.bordered)
          .font(.caption2)
      }
    }
    .padding(.vertical, 2)
  }

  @ViewBuilder private func reviewButtons(_ assistant: WidgetSnapshot.Assistant) -> some View {
    Button { session.review(assistant) } label: { Text("Review").foregroundStyle(.black) }
      .buttonStyle(.borderedProminent)
      .tint(.teal)
    if assistant.declinable != nil {
      Button(role: .destructive) { declining = assistant } label: { Text("Decline").foregroundStyle(.white) }
        .buttonStyle(.bordered)
    }
  }

  @ViewBuilder private func status(_ assistant: WidgetSnapshot.Assistant) -> some View {
    if let status = assistant.status {
      Text(status).font(.caption2).foregroundStyle(color(assistant.standing))
    }
  }

  private func color(_ standing: WidgetSnapshot.Standing) -> Color {
    switch standing {
    case .needsYou: .orange
    case .failed: .red
    case .interrupted, .unchecked: .secondary
    case .working, .quiet: .blue
    }
  }

  private func pinnedRow(_ assistant: WidgetSnapshot.Assistant) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(assistant.name).font(.headline).lineLimit(2)
      TextFieldLink(prompt: Text("Draft for \(assistant.name)")) {
        Label("Dictate draft", systemImage: "mic.fill")
          .font(.caption2)
      } onSubmit: { text in
        session.queueDraft(to: assistant, text: text)
      }
    }
    .padding(.vertical, 2)
  }
}
