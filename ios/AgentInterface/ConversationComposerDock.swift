import SwiftUI

// Composer dock, live activity row, retry controls, computer peek, and read-position persistence for `ConversationView`.
extension ConversationView {
  /// The web's reading position: the latest settled message while following, otherwise the top settled one in view.
  var readPosition: String? {
    TranscriptDividers.readingPosition(
      messages: store.conversation?.messages ?? [],
      following: scroll.mode.isFollowing,
      visibleMessage: visibleMessage)
  }

  var readPlace: ReadPlace? {
    guard let id = readPosition else { return nil }
    return store.readPlace(id, in: bot.id)
  }

  /// As the chat leaves the screen: its place now while it is still the open chat, or the last one kept from then.
  func saveReadPositionNow() {
    readSaveTask?.cancel()
    guard let place = readPlace ?? bookkeeping.lastReadPlace else { return }
    store.markRead(place)
  }

  func saveReadPosition() {
    readSaveTask?.cancel()
    guard visible, scroll.placed, let place = readPlace else { return }
    bookkeeping.lastReadPlace = place
    readSaveTask = store.markReadSoon(place)
  }

  /// Expands the latest turn's work disclosure (and matching tool call if present) and scrolls it into view.
  func inspectToolCall(_ callId: String, proxy: ScrollViewProxy) {
    var target: (turn: ConversationTurn, groups: [CoordinationGroup])?
    for turn in store.turns.reversed() {
      let presentation = TurnPresentation(turn: turn, advanced: advanced)
      if !presentation.groups.isEmpty || (advanced && !presentation.reasoning.isEmpty) {
        target = (turn, presentation.groups)
        break
      }
    }
    guard let turn = target?.turn ?? store.turns.last else { return }
    let groups = target?.groups ?? []
    let hasCallInTurn = groups.contains { group in
      group.messages.contains { $0.toolCall?.id == callId }
    }
    inspectedToolCall = InspectedToolCall(turnId: turn.id, callId: callId)
    let targetId = hasCallInTurn ? "tool-call-\(callId)" : "turn-work-\(turn.id)"
    jumpToLatestTask?.cancel(); jumpToLatestTask = nil
    scroll.startReading()
    Task { @MainActor in
      proxy.scrollTo(turn.id, anchor: .center)
      await Task.yield()
      if reduceMotion {
        proxy.scrollTo(targetId, anchor: .center)
      } else {
        withAnimation(.easeOut(duration: 0.3)) {
          proxy.scrollTo(targetId, anchor: .center)
        }
      }
    }
  }

  var composer: some View {
    ComposerView(bot: bot, focused: $composerFocused) { latestTrigger += 1 }
  }
}

/// Derives the "First unread" / "Resume reading" pill inside its own view so streamed turn updates
/// never re-evaluate `ConversationView.body`.
struct CatchUpReadingOverlay: View {
  var anchor: TranscriptUnreadAnchor?
  var onJump: (TranscriptDividers.CatchUp) -> Void
  @Environment(AppStore.self) private var store

  var body: some View {
    if let place = TranscriptDividers.catchUp(turns: store.turns, anchor: anchor, hasEarlier: store.earlierCount > 0) {
      Button {
        onJump(place)
      } label: {
        Label(place.unread ? "First unread" : "Resume reading", systemImage: "arrow.up")
          .font(.subheadline).padding(.horizontal, 16).frame(minHeight: 44)
          .glassSurface(Capsule(), interactive: true)
      }.accessibilityIdentifier("catchUpReading").frame(maxWidth: .infinity).padding(.bottom, 8)
    }
  }
}

/// The running turn's live activity row. Reads `store.turns` and `store.conversation` inside its
/// own view so streamed patches do not re-evaluate `ConversationView.body`.
struct LiveActivityRow: View {
  var bot: Bot
  var advanced: Bool
  var inspect: (String) -> Void
  var focusComposer: () -> Void
  @Environment(AppStore.self) private var store

  var body: some View {
    let live = LiveWork(turn: store.turns.last, toolCalls: store.conversation?.toolCalls)
    let working = [.thinking, .working].contains(store.activity)
    let recovering = store.activity == .failed || store.activity == .interrupted
    let turnCalls = working && store.activity != .disconnected ? (store.conversation?.toolCalls ?? []) : []
    HStack(alignment: recovering ? .top : .center, spacing: 12) {
      AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: store.activity == .blocked ? .idle : store.activity, size: 52, name: bot.name, botId: bot.id,
        prop: store.activity != .disconnected ? AvatarProp.from(toolCalls: store.conversation?.toolCalls) : nil)
        // The status beside it says the same in words, and names states the drawing does not.
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        if recovering {
          Text(store.activity == .failed ? "\(bot.name) couldn't finish." : "\(bot.name)'s task was interrupted.")
            .font(.body.weight(.semibold)).accessibilityIdentifier("recoveryTitle")
          if let detail = store.conversation?.activity.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            Text(detail).font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("recoveryDetail")
          }
          if store.activity == .interrupted {
            Text("Review the last actions above before continuing.").font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4)
          }
          if let reference = store.conversation?.activity.reference {
            Text("Reference \(reference)").font(.caption).foregroundStyle(Palette.muted).textSelection(.enabled)
              .padding(.top, 4).accessibilityIdentifier("recoveryReference")
          }
        } else {
          ShimmerText(
            text: ActivitySentence.text(name: bot.name, state: store.activity, detail: store.conversation?.activity.detail),
            moving: [.thinking, .working, .waiting].contains(store.activity))
        }
        if working && !turnCalls.isEmpty {
          WorkTapeView(calls: turnCalls) { callId in
            inspect(callId)
          }
        }
        if working, let receipt = live.receipt {
          HStack(spacing: 8) {
            Text(receipt).font(.caption).foregroundStyle(Palette.muted).lineLimit(1).accessibilityIdentifier("liveReceipt")
            if ComputerHandoff.usesComputer(store.conversation?.toolCalls?.last { $0.status == "running" }?.name) {
              Button { store.openComputer = ComputerOpening(take: false) } label: {
                Label("Watch", systemImage: "desktopcomputer").font(.caption.weight(.semibold)).padding(.horizontal, 6).frame(minHeight: 44)
                  .contentShape(Rectangle())
              }.buttonStyle(.borderless)
                .accessibilityLabel("Watch \(bot.name) on the computer").accessibilityIdentifier("liveWatch")
            }
          }
        }
        if working && advanced, let line = live.reasoning {
          Text(line).font(.caption).italic().foregroundStyle(Palette.muted).lineLimit(2).accessibilityIdentifier("liveReasoning")
        }
        if let offer = store.retryOffer { retryControls(offer) }
        if let refusal = store.retryRefusal { refusedRetry(refusal) }
      }
      Spacer(minLength: 0)
    }.padding(.vertical, 8).accessibilityElement(children: .contain).accessibilityIdentifier("liveActivity")
  }

  /// A retry the runtime refused, which stays refused: the reason, and the message back in the composer.
  @ViewBuilder private func refusedRetry(_ refusal: AppStore.RetryRefusal) -> some View {
    Text(refusal.text).font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("retryRefused")
    Button("Put my message in the message box") {
      guard let left = store.putRetriedMessageInDraft(refusal.message) else {
        AccessibilityNotification.Announcement("Your message is still sending. Try again once it has gone.").post()
        return
      }
      focusComposer()
      AccessibilityNotification.Announcement(left > 0
        ? "Your message is in the message box, without \(left) of its files: a message can carry only \(UploadRules.maxAttachments)."
        : "Your message is in the message box.").post()
    }.buttonStyle(.accentProminent).controlSize(.large).font(.subheadline).padding(.top, 8)
      .disabled(store.sendingDraft || !store.draftReady)
      .accessibilityIdentifier("retryPutBack")
  }

  /// Retry for a failed turn, and while its outcome is unknown, what is being done about it.
  @ViewBuilder private func retryControls(_ offer: AppStore.RetryOffer) -> some View {
    if offer.checking {
      Text(offer.resendable ? "Checking whether the retry arrived… Retry sends the same request again, so it can't run twice." : RetryTurn.unconfirmedNotice)
        .font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4).accessibilityIdentifier("retryChecking")
    } else {
      Text("Retry sends your last message again. Your draft stays as it is.")
        .font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4)
    }
    Button { Task { await store.retry() } } label: {
      HStack(spacing: 6) {
        if offer.busy { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.clockwise").accessibilityHidden(true) }
        Text(offer.busy ? "Retrying…" : "Retry")
      }
    }.buttonStyle(.accentProminent).controlSize(.large).font(.subheadline).padding(.top, 8)
      .disabled(!offer.enabled || !store.connected || !store.supports(.chat))
      .accessibilityHint(offer.checking ? "Sends the same request again, so it can't run twice. Your draft stays as it is."
        : "Sends your last message again. Your draft stays as it is.")
      .accessibilityIdentifier("retryTurn")
  }
}

/// The watch-only desktop view docked above the composer while the turn's tools use the computer.
/// Reads `store.conversation?.toolCalls` and `store.turns.last` here rather than in `ConversationView`.
struct ComputerPeekOverlay: View {
  var botName: String
  @Binding var dismissedTurn: String?
  @Environment(AppStore.self) private var store
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var presence: ComputerPeekRules.Presence {
    ComputerPeekRules.presence(selected: true, computerOpen: store.openComputer != nil, active: store.activity.active,
      toolNames: store.conversation?.toolCalls?.map(\.name) ?? [], turn: store.turns.last?.id, dismissedTurn: dismissedTurn)
  }

  var body: some View {
    let current = presence
    Group {
      switch current {
      case .peek:
        let turn = store.turns.last?.id
        ComputerPeekView(name: botName, open: { store.openComputer = ComputerOpening(take: false) }, dismiss: { dismissedTurn = turn })
          .transition(reduceMotion ? .identity : .opacity)
      case .restore:
        ComputerPeekRestorePill(label: "Show live desktop", systemImage: "desktopcomputer", identifier: "computerPeekRestore") {
          dismissedTurn = nil
        }.transition(reduceMotion ? .identity : .opacity)
      case .hidden:
        EmptyView()
      }
    }
    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: current)
  }
}

/// The running turn's live line: the current tool's receipt, as Simple presentation words it, and
/// the latest line of exposed reasoning.
struct LiveWork: Equatable {
  var receipt: String?
  var reasoning: String?
  @MainActor init(groups: [CoordinationGroup], reasoning: [String], toolCalls: [ToolCall]?) {
    let calls = groups.flatMap(\.messages).compactMap(\.toolCall) + (toolCalls ?? [])
    receipt = calls.last { $0.status == "running" }.map { "\(ActionReceiptView(call: $0).label) · \(WorkTape.toolTitle($0.name))" }
    self.reasoning = reasoning.last.flatMap { part in
      part.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.last { !$0.isEmpty }
    }
  }
  @MainActor init(presentation: TurnPresentation?, toolCalls: [ToolCall]?) {
    self.init(groups: presentation?.activityGroups ?? [], reasoning: presentation?.reasoning ?? [], toolCalls: toolCalls)
  }
  @MainActor init(turn: ConversationTurn?, toolCalls: [ToolCall]?) {
    self.init(presentation: turn.map { TurnPresentation(turn: $0, advanced: false) }, toolCalls: toolCalls)
  }
}
