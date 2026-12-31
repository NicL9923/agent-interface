import SwiftUI

// Transcript scrolling, history paging, message rows, tool activity, and reply watch for `ConversationView`.
extension ConversationView {
  var pendingCardIDs: [String] {
    store.attention.map { "attention-" + $0.id }
      + store.confirmations.map { "confirmation-" + $0.id }
  }

  var transcript: some View {
    let anchored = anchoredMessage
    let openRoom = openAnchorRoom(for: anchored)
    let room = anchorRoom(for: anchored, openRoom: openRoom)
    return ScrollViewReader { proxy in
      transcriptWithNavigation(proxy, anchored: anchored, anchorRoom: room)
        .onChange(of: store.outgoing?.id) { _, id in
          guard let id, scroll.attachSentAnchor(requestId: id) else { return }
          anchorTop = nil
          anchorFilled = nil
          sentAnchorText = store.transcript?.messages.first { $0.id == id }?.text
          sentAnchorMessage = nil
          scrollToAnchor(proxy)
        }
        .onChange(of: openRoom) { _, room in
          if room == 0, anchorTop != nil, let message = anchoredMessage { anchorFilled = message }
        }
        .onChange(of: room) { old, room in
          // The room below the sent message exists only after a layout pass, and grows again if the
          // keyboard dismisses; keep a held sent message at the top whenever room expands. Once the
          // reader drags away, the room stays but nothing scrolls back to it.
          if scroll.anchorRoomChanged(from: old, to: room) { scrollToAnchor(proxy) }
        }
        .onChange(of: store.sending) { _, sending in
          scroll.clearWaitingSendAnchorIfIdle(sending: sending, hasOutgoing: store.outgoing != nil)
          resumeFollowingIfAtEnd()
        }
        .onChange(of: store.receipt) { _, receipt in
          if let receipt, receipt.requestId == scroll.mode.sentAnchorRequestId, let id = receipt.messageId {
            sentAnchorMessage = id
          }
        }
        .overlay(alignment: .bottom) { bottomOverlays(proxy) }
        .refreshable {
          await store.refreshConversation()
          await store.reconcilePending()
        }
        .onChange(of: visibleMessage) { _, _ in saveReadPosition() }
        // A progress line arrives mid-task and is not something to catch up on, so it never counts as new.
        // The store keeps this ID as its own narrow value, so a streamed patch never scans the messages here.
        .onChange(of: store.lastVisibleMessageId) { old, new in
          if let old, old != new, scroll.mode.countsUnseen {
            let messages = (store.conversation?.visibleMessages ?? []).filter { !$0.isProgressLine }
            scroll.messagesArrived(messages.firstIndex { $0.id == old }.map { messages.count - $0 - 1 } ?? 1)
          }
        }
        // After Send, the new message is held near the top and its reply grows below it, instead of
        // the transcript pinning to the bottom. Following resumes once the reader reaches the end.
        .onChange(of: latestTrigger) { _, _ in
          cancelScrollTasks()
          catchUpState.clear()
          scroll.beginSend()
        }
        .onChange(of: findTarget) { _, target in
          if let id = target?.id {
            jumpToLatestTask?.cancel(); jumpToLatestTask = nil
            if scroll.mode.heldMessageId != id { scroll.startReading() }
            scrollToMessage(id, anchor: .top, proxy: proxy)
          }
        }
        // VoiceOver reads each settled reply once, as the web's live region does.
        .onChange(of: store.replyAnnouncement) { _, reply in
          if visible, let reply, reply.botId == bot.id { AccessibilityNotification.Announcement("\(bot.name) replied: \(reply.text)").post() }
        }
        .onDisappear { saveReadPositionNow() }
    }
  }

  func transcriptWithNavigation(_ proxy: ScrollViewProxy, anchored: String?, anchorRoom: CGFloat) -> some View {
    transcriptScroll(proxy, anchored: anchored, anchorRoom: anchorRoom)
      .onChange(of: store.conversationBotId, initial: true) { _, id in
        guard let id, id != bookkeeping.openedBot else { return }
        // Like the web, a chat always opens at its latest message, unless search opened it at one.
        bookkeeping.open(id)
        cancelScrollTasks()
        catchUpState.open(anchor: TranscriptDividers.captureAnchor(
          messages: store.conversation?.messages ?? [],
          readPosition: store.readingPosition(in: id),
          readThroughAt: store.readHere.seenAt(id)))
        scroll.resetForBot()
        visibleMessage = nil
        highlighted = nil
        sentAnchorText = nil; sentAnchorMessage = nil; anchorTop = nil; anchorFilled = nil
        if store.focusedMessage?.botId == id { showFocus(proxy) }
        else if let request = store.attention.first, request.kind == "clarify" {
          scroll.beginOpeningCard(target: "attention-" + request.id)
          placeOpeningCard(proxy)
        }
        else {
          // Even on iOS 18+, `.defaultScrollAnchor(.bottom, for: .initialOffset)` computes its
          // first offset against estimated `LazyVStack` row heights, which can overshoot into
          // blank space on mixed-height Markdown chats. Explicitly realize the last turn and settle.
          settleAtLatest(proxy, restart: true)
        }
      }
      // An uncached chat swaps `.id(store.hasConversation)` from `false` to `true` when its
      // first page arrives, creating a fresh ScrollView while the outer viewport height stays unchanged.
      .onChange(of: store.hasConversation) { _, loaded in
        // Either way the new ScrollView starts idle, and never says so.
        bookkeeping.scrollViewReplaced()
        guard loaded, scroll.mode.isFollowing, store.focusedMessage?.botId != bot.id,
          store.attention.first?.kind != "clarify"
        else { return }
        settleAtLatest(proxy, restart: false)
      }
      .onChange(of: store.focusedMessage, initial: true) { _, _ in showFocus(proxy) }
      .onChange(of: store.transcriptMessageCount) { _, _ in if store.focusedMessage != nil { showFocus(proxy) } }
      .onChange(of: store.attentionScrollRequest) { _, request in if request != nil { showAttention(proxy) } }
      .onChange(of: store.keyboardCommand) { _, command in
        if command?.kind == .jumpLatest, store.viewingBotId == bot.id { jumpToLatest(proxy) }
      }
      .onChange(of: pendingCardIDs) { _, ids in
        if scroll.clearAttentionIfRemoved(pendingIds: ids) {
          scrollToLatest(proxy)
        }
      }
  }

  func transcriptScroll(_ proxy: ScrollViewProxy, anchored: String?, anchorRoom: CGFloat) -> some View {
    let view = withoutRelays
    sentAnchorRelay.box.onTop = { id, top in
      guard id == view.anchoredMessage, abs((view.anchorTop ?? -.infinity) - top) > 0.5 else { return }
      view.anchorTop = top
    }
    // Refilled in place each render: the relay's identity never changes, so no row renders for it.
    let actions = actionsRelay.box
    actions.selectMessageText = { view.selectingTextMessage = $0 }
    actions.openReplyFile = { id in view.artifactSheet = ArtifactSheetPresentation(focus: id) }
    actions.hideRoutineRuns = { run in
      view.store.setRunsShown(botId: view.bot.id, routineId: run.routineId, shown: false)
      view.runUndo.show(UndoToast(message: "Hid \(run.routineName) runs from this chat", change: .routineRuns(botId: view.bot.id, routineId: run.routineId)))
    }
    actions.scrollTranscript = { id in
      if view.scroll.mode.openingCardTarget != nil { view.scroll.startReading() }
      view.scrollToMessage(id, anchor: .center, animated: true, proxy: proxy)
    }
    return ScrollView {
      // LazyVStack virtualizes off-screen turns so tapping a cached chat only builds and measures
      // the bottom turns visible on Frame 0 and never stalls scrolling after opening.
      transcriptRows(proxy, anchorRoom: anchorRoom).padding(EdgeInsets(top: 16, leading: 16, bottom: 6, trailing: 16)).coordinateSpace(name: OpeningCardMetrics.contentSpace)
        .frame(maxWidth: 752, alignment: .leading).frame(maxWidth: .infinity)
        .disclosureGroupStyle(TranscriptDisclosureStyle())
        .environment(\.transcriptConnected, store.connected)
        .environment(\.transcriptRecipient, bot.name)
        .environment(\.transcriptUserId, store.bootstrap?.user.id)
        .environment(\.transcriptSharedChat, bot.othersCanWrite)
        .environment(\.transcriptOwnRows, store.ownRows)
        .environment(\.transcriptHasSession, store.conversationSessionId != nil)
        .environment(\.transcriptActionsRelay, actionsRelay)
        .environment(\.openReplyFile, actionsRelay.openReplyFile)
        .environment(\.foundMessage, findTarget?.id ?? highlighted)
        .environment(\.findPassageTarget, findTarget)
        .environment(\.chatBubbles, chatPreferences.chatStyleChoice == .bubbles)
        .environment(\.ownBubbleFill, ownBubbleFill)
        .environment(\.sentAnchor, anchored)
        .environment(\.sentAnchorRelay, sentAnchorRelay)
        // Snapped to half points, so a settling deceleration does not call back for sub-pixel drift.
        // Place the "latest" target outside the outer padding so scrolling to it lands at remaining == 0
        // relative to this measured frame (not 6pt short).
        .overlay(alignment: .bottom) { Color.clear.frame(height: 1).allowsHitTesting(false).id("latest") }
        .onGeometryChange(for: TranscriptMetrics.self) { geometry in
          TranscriptMetrics(snapping: geometry.frame(in: .named("transcript")))
        } action: { contentMoved(to: $0, proxy) }
    }
    // Separate the loading placeholder from the loaded transcript so an uncached chat gets a fresh
    // `.initialOffset` at the bottom the moment its first page arrives, without flashing the top.
    .id(store.hasConversation)
    .transcriptInitialBottomAnchor()
    .scrollPosition(id: $visibleMessage, anchor: .top)
    .coordinateSpace(name: "transcript")
    .background { RoutineRunsPoller(botId: bot.id, feed: routineRuns) }
    .onGeometryChange(for: CGFloat.self) {
      // The whole frame, under the message box too: the transcript's end includes room for the box.
      $0.size.height
    } action: { nextHeight in
      let previousHeight = viewportHeight
      viewportHeight = nextHeight
      guard nextHeight > 0 && previousHeight != nextHeight else { return }
      if previousHeight == 0 {
        guard scroll.mode.isFollowing else { return }
        if bookkeeping.content.height > 0 {
          let end = bookkeeping.endPosition(viewport: nextHeight)
          let atLatest = end.isAtLatest
          if atLatest != scroll.atEnd { scroll.atEnd = atLatest }
          if end == .atEnd && store.conversation != nil && !scroll.earlierEdgeVisible {
            scroll.placed = true
          } else {
            settleAtLatest(proxy, restart: false)
          }
        } else if store.conversation != nil {
          settleAtLatest(proxy, restart: false)
        }
        return
      }
      if scroll.mode.isFollowing { scrollToLatest(proxy) }
      else if scroll.mode.pinsSentAnchor && anchoredMessage != nil && anchorRoom > 0 { scrollToAnchor(proxy) }
      else if let held = scroll.mode.heldMessageId { Task { @MainActor in scrollToMessage(held, anchor: .top, proxy: proxy) } }
      else { placeOpeningCard(proxy) }
    }
    .modifier(OnDrag(action: {
      jumpToLatestTask?.cancel()
      jumpToLatestTask = nil
      scroll.userDragged(hasConversation: store.conversation != nil)
    }, beganScrolling: {
      scroll.beganScrolling()
    }, interactingChanged: {
      bookkeeping.userInteracting = $0
    }, idleChanged: { idle in
      bookkeeping.scrollIdle = idle
      guard idle, viewportHeight > 0, bookkeeping.content.height > 0, !bookkeeping.userInteracting else { return }
      let end = bookkeeping.endPosition(viewport: viewportHeight)
      if end == .pastEnd {
        if scroll.mode.isFollowing {
          settleAtLatest(proxy, restart: false)
        } else {
          Task { @MainActor in
            guard bookkeeping.scrollIdle, !bookkeeping.userInteracting else { return }
            if visibleMessage != nil { visibleMessage = nil }
            proxy.scrollTo("latest", anchor: .bottom)
          }
        }
      }
    }))
    // Saving the offline library waits while the transcript is dragged or decelerating.
    .modifier(OfflineWritesWaitForScroll())
    .scrollDismissesKeyboard(.interactively)
    // A short chat cannot be dragged, so a tap anywhere on the transcript puts the keyboard away
    // too. It runs beside the transcript's own buttons and links rather than instead of them.
    .simultaneousGesture(TapGesture().onEnded {
      if scroll.mode.openingCardTarget != nil { scroll.startReading() }
      if composerFocused { composerFocused = false }
    })
    .accessibilityIdentifier("conversationTranscript")
  }

  func transcriptRows(_ proxy: ScrollViewProxy, anchorRoom: CGFloat) -> some View {
    LazyVStack(alignment: .leading, spacing: 18) {
      if store.earlierCount > 0 { earlierButton(proxy) }
      // The transcript includes a message still on its way.
      if store.hasConversation && store.earlierCount == 0 && !store.transcriptIsEmpty {
        Text("This is the start of your conversation with \(bot.name).").font(.caption).foregroundStyle(Palette.muted).frame(maxWidth: .infinity)
      }
      emptyState
      TranscriptTurnsHost(
        botId: bot.id, advanced: advanced, inspectedToolCall: inspectedToolCall, unreadAnchor: catchUpState.anchor,
        routineRuns: routineRuns, runPlacement: runPlacement)
      // The row says what the assistant is doing. A lost connection is the notice's news, not the assistant's.
      if store.activityRowShown {
        LiveActivityRow(bot: bot, advanced: advanced, inspect: { inspectToolCall($0, proxy: proxy) }, focusComposer: { composerFocused = true })
      }
      // A request or confirmation this device just settled keeps its line a moment after the runtime stops listing it.
      let listedRequests = Set(
        store.attention.map(\.id)
          + store.confirmations.map { "confirm:\($0.id)" }
      )
      ForEach(SettledRequests.shared.lingering(botId: bot.id, listed: listedRequests)) { SettledReceiptRow(text: $0.text) }
      // Questions and secure requests come before approvals, as on the web.
      ForEach(store.attention) { request in
        let target = "attention-" + request.id
        AttentionView(request: request, botId: bot.id, interacted: {
          scroll.cardInteracted(atEnd: scroll.atEnd)
        }, sendStarted: {
          scroll.follow()
          scrollToLatest(proxy)
        }).id(target)
          .onGeometryChange(for: OpeningCardMetrics?.self) { OpeningCardMetrics($0) } action: { openingCardMoved($0, target, proxy) }
      }
      ForEach(store.confirmations) { item in
        let target = "confirmation-" + item.id
        ActionConfirmationCardView(
          confirmation: item,
          pending: { store.confirmations.contains(item) },
          disabled: !store.connected,
          onDone: { Task { await store.refreshConversation() } }
        )
        .padding(14)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.line))
        .id(target)
      }
    }
    .scrollTargetLayout()
    .coordinateSpace(name: SentAnchorTop.space)
    .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { next in
      if abs(contentEnd - next) > 0.5 { contentEnd = next }
    }
    // Keep SendAnchor room and composer clearance outside LazyVStack's children (as padding) so
    // LazyVStack stays the ScrollView's direct target layout (preserving `.scrollPosition` across
    // earlier-history prepends). The "latest" overlay sits outside the outer padding in `transcriptScroll`.
    .padding(.bottom, anchorRoom + composerHeight + 18)
  }

  func earlierButton(_ proxy: ScrollViewProxy) -> some View {
    Button { loadEarlier(proxy) } label: {
      HStack(spacing: 7) {
        if store.loadingEarlier { ProgressView() }
        Text(store.loadingEarlier ? "Loading earlier messages…" : scroll.earlierFailed ? "Try loading earlier messages again" : "Show earlier messages")
      }
    }.buttonStyle(.bordered).disabled(store.loadingEarlier || !store.connected).frame(maxWidth: .infinity)
      .onGeometryChange(for: Bool.self) { geometry in geometry.frame(in: .named("transcript")).maxY >= -600 } action: {
        scroll.earlierEdgeVisible = $0
        if !$0 && viewportHeight > 0 && bookkeeping.content.height > 0
          && bookkeeping.endPosition(viewport: viewportHeight) == .atEnd
          && scroll.mode.isFollowing && store.hasConversation
        {
          scroll.placed = true
        }
      }
      .onDisappear { scroll.earlierEdgeVisible = false }
      .task(id: "\(store.earlierCount):\(scroll.earlierEdgeVisible):\(scroll.placed):\(scroll.mode.isFollowing):\(scroll.anchoringEarlier)") {
        // A failed page waits for the button, as on the web, instead of retrying on every scroll.
        // Auto-paging runs only once the reader has scrolled away from the bottom (`!following`),
        // never while opening at the latest message or while anchoring the previous page.
        guard scroll.earlierEdgeVisible, scroll.placed, !scroll.mode.isFollowing, !scroll.anchoringEarlier, !scroll.earlierFailed, store.connected, !store.loadingEarlier else { return }
        loadEarlier(proxy)
      }
  }

  @ViewBuilder var emptyState: some View {
    if !store.hasConversation {
      if store.offlineSavedAt != nil {
        ContentUnavailableView("No saved messages", systemImage: "wifi.slash",
          description: Text(store.draftReady ? "Reconnect to load this assistant's conversation. You can keep writing a draft." : "Reconnect to load this assistant's conversation and saved draft."))
      } else if store.connectionShown {
        // Never read, so not known to be empty: the notice above the composer says why and retries.
        VStack(spacing: 14) {
          AvatarView(avatar: bot.avatar ?? AvatarConfig(), state: .disconnected, size: 112, name: bot.name, forceReducedMotion: true)
          Text("This conversation hasn't loaded yet").font(.title2.bold())
          Text("It will show here as soon as the connection is back.").foregroundStyle(Palette.secondaryText)
        }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 36)
          .accessibilityElement(children: .combine).accessibilityIdentifier("conversationNotLoaded")
      } else { ProgressView("Opening your conversation…").frame(maxWidth: .infinity).padding(40) }
    } else if store.transcriptIsEmpty && [.idle, .done].contains(store.activity) {
      let description = bot.description.flatMap { $0.isEmpty ? nil : $0 } ?? "Tap an example or type your own."
      VStack(spacing: 14) {
        AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 112, name: bot.name, forceReducedMotion: true)
        Text("What can \(bot.name) help with?").font(.title2.bold())
        Text(description).foregroundStyle(Palette.secondaryText)
        VStack(spacing: 8) {
          ForEach(Array(ExampleRequest.all.enumerated()), id: \.offset) { index, example in
            Button {
              store.editComposer { $0.text = ExampleRequest.draft(adding: example, to: $0.text) }
              composerFocused = true
            } label: {
              Text(example).frame(minHeight: 30)
            }.buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.regular).disabled(!store.draftReady)
              .accessibilityHint("Adds this to your message without sending it.")
              .accessibilityIdentifier("exampleRequest.\(index)")
          }
        }
        if !store.supports(.chat) { Text(store.reason(.chat)).font(.footnote).foregroundStyle(Palette.secondaryText) }
      }.multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 36).id("welcome")
    }
  }

  /// The pill appears once the reader has left the latest message, except over an attention card.
  var showJumpButton: Bool {
    !scroll.mode.isFollowing && !scroll.atEnd && scroll.mode.attentionTarget == nil && store.hasConversation
  }

  /// Everything that floats over the transcript's end, in one stack above the message box so none
  /// covers another on a narrow phone: the computer peek on top, then the jump pill, then the undo
  /// toast. Each animates only its own appearance, and not at all under Reduce Motion.
  func bottomOverlays(_ proxy: ScrollViewProxy) -> some View {
    let jump = showJumpButton
    let toast = runUndo.current
    return VStack(alignment: .trailing, spacing: 0) {
      ComputerPeekOverlay(botName: bot.name, dismissedTurn: $peekDismissedTurn)
      if jump { jumpButton(proxy).frame(maxWidth: .infinity) }
      else if !catchUpState.dismissed, catchUpState.anchor != nil, !findOpen, scroll.mode.isFollowing, store.hasConversation {
        CatchUpReadingOverlay(anchor: catchUpState.anchor) { place in
          catchUpState.dismiss()
          if store.conversation?.messages.contains(where: { $0.id == place.id }) == true {
            jumpToLatestTask?.cancel(); jumpToLatestTask = nil
            scroll.startReading()
            highlight(place.id)
            scrollToMessage(place.id, anchor: .top, proxy: proxy)
          } else {
            Task { await store.openConversation(botId: bot.id, atMessage: place.id) }
          }
        }
      }
      if let toast {
        TranscriptUndoToast(toast: toast, queue: $runUndo) { change in
          undoTaps += 1
          Task { await store.undo(change) }
        }.frame(maxWidth: .infinity)
      }
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
    .sensoryFeedback(.selection, trigger: undoTaps)
    .padding(.bottom, composerHeight)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: jump)
    .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: toast)
  }

  func jumpButton(_ proxy: ScrollViewProxy) -> some View {
    let label = scroll.unseen == 0 ? "Jump to latest" : "\(scroll.unseen) new \(scroll.unseen == 1 ? "message" : "messages")"
    return Button { jumpToLatest(proxy) } label: {
      Label(label, systemImage: "arrow.down").font(.subheadline).padding(.horizontal, 16).padding(.vertical, 10)
        .glassSurface(Capsule(), interactive: true)
        .padding(.vertical, 3).contentShape(Rectangle())
    }.accessibilityLabel(scroll.unseen == 0 ? label : label + ", jump to latest")
      .accessibilityIdentifier("jumpToLatest").padding(.horizontal, 12).padding(.vertical, 9).transition(.opacity)
  }

  /// Content grew or the reader scrolled. Growth keeps a follower at the end; a scroll decides
  /// whether the reader is following, as the web's scroll handler does.
  func contentMoved(to next: TranscriptMetrics, _ proxy: ScrollViewProxy) {
    guard viewportHeight > 0 else {
      bookkeeping.content = next
      return
    }
    let previous = bookkeeping.move(to: next)
    let userInteracting = bookkeeping.userInteracting
    let end = TranscriptEnd.classify(top: next.top, height: next.height, viewport: viewportHeight)
    let tracksPhase: Bool = {
      if #available(iOS 18, *) { return true }
      return false
    }()
    let atLatest = end.showsAtLatest(scrollIdle: bookkeeping.scrollIdle, tracksScrollPhase: tracksPhase)
    if atLatest != scroll.atEnd { scroll.atEnd = atLatest }
    // On iOS 18+, if the scroll view rests idle past the real end of content in blank space (never
    // mid-drag or during a rubber-band deceleration bounce), clamp it back to the real bottom.
    if tracksPhase && bookkeeping.scrollIdle && end == .pastEnd && !userInteracting && next.height > 0 {
      if scroll.mode.isFollowing {
        settleAtLatest(proxy, restart: false)
      } else {
        Task { @MainActor in
          guard bookkeeping.scrollIdle, !bookkeeping.userInteracting else { return }
          if visibleMessage != nil { visibleMessage = nil }
          proxy.scrollTo("latest", anchor: .bottom)
        }
      }
      return
    }
    // History pages in only once the opened chat is seen at its real end, never while overshot
    // in blank space or still at the top waiting for the first scroll.
    // Each write below is guarded: this runs on every scrolled frame, and only a real change may render.
    if !scroll.placed && end == .atEnd && scroll.mode.isFollowing && store.conversation != nil && !scroll.earlierEdgeVisible {
      scroll.placed = true
    }
    if next.height != previous.height {
      if scroll.mode.isFollowing { scrollToLatest(proxy) }
      else if scroll.mode.isAnchorScrollPending && anchoredMessage != nil && anchorRoom > 0 && !userInteracting {
        scroll.setAnchorScrollPending(false)
        scrollToAnchor(proxy)
      }
      // A reloaded window can finish its layout after the scroll to the found message.
      else if let held = scroll.mode.heldMessageId { Task { @MainActor in scrollToMessage(held, anchor: .top, proxy: proxy) } }
      else { placeOpeningCard(proxy) }
      return
    }
    // On iOS 18+, `OnDrag` stops following on the reader's own drag, so `LazyVStack` height/offset
    // jitter never turns off following on launch. Once placed, a non-drag move away from the end
    // (such as tapping the status bar to scroll to the top) leaves following so "Jump to latest" shows.
    if scroll.mode.isFollowing {
      if #unavailable(iOS 18) {
        if !atLatest && jumpToLatestTask == nil && Date() >= scroll.mode.jumpingUntil { scroll.startReading() }
      } else if !atLatest && !userInteracting && jumpToLatestTask == nil && Date() >= scroll.mode.jumpingUntil {
        if !scroll.placed {
          settleAtLatest(proxy, restart: false)
        } else {
          scroll.startReading()
        }
      }
    } else if scroll.resumesFollowing(top: next.top, height: next.height, viewport: viewportHeight,
      anchorRoom: anchorRoom, userInteracting: userInteracting)
    {
      scroll.follow()
    }
    if atLatest && scroll.needsReachedLatest { scroll.reachedLatest() }
  }

  /// Follows again when the transcript already rests at its true end, for a change to `.reading` that
  /// moves nothing, so no scroll callback would ask: a hold ending, or a send the server never named.
  /// Otherwise a short chat stays put while the next reply grows below the box. Only from `.reading`:
  /// a send's anchor can have no room laid out yet, and must not be taken for the end.
  func resumeFollowingIfAtEnd() {
    guard scroll.mode == .reading, viewportHeight > 0, bookkeeping.content.height > 0,
      scroll.resumesFollowing(top: bookkeeping.content.top, height: bookkeeping.content.height, viewport: viewportHeight,
        anchorRoom: anchorRoom, userInteracting: bookkeeping.userInteracting)
    else { return }
    scroll.follow()
  }

  /// Scrolls to a message even when its enclosing `ConversationTurnView` has not yet been
  /// materialized by `LazyVStack`: first scrolls to the turn's top-level ID to realize it, then
  /// refines to the exact message ID inside that turn.
  func scrollToMessage(_ id: String, anchor: UnitPoint, animated: Bool = false, proxy: ScrollViewProxy) {
    visibleMessage = nil
    let turnId = store.turns.first { $0.messages.contains { $0.id == id } }?.id
    let jump = {
      if let turnId, turnId != id { proxy.scrollTo(turnId, anchor: anchor) }
      proxy.scrollTo(id, anchor: anchor)
    }
    if animated && !reduceMotion { withAnimation(.easeOut(duration: 0.3)) { jump() } } else { jump() }
    if let target = findTarget, target.id == id {
      Task { @MainActor in
        await Task.yield()
        guard findTarget == target else { return }
        jump()
        proxy.scrollTo(target, anchor: .top)
      }
    } else if let turnId, turnId != id {
      Task { @MainActor in
        await Task.yield()
        if animated && !reduceMotion { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: anchor) } }
        else { proxy.scrollTo(id, anchor: anchor) }
      }
    }
  }

  /// Puts the sent message at the top of the transcript, unless the reader dragged away from it.
  func scrollToAnchor(_ proxy: ScrollViewProxy) {
    guard scroll.mode.pinsSentAnchor, let id = anchoredMessage else { return }
    visibleMessage = nil
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo(id, anchor: .top) } else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(id, anchor: .top) } }
    }
  }

  /// Scrolls to the message search or find opened the chat at, once it is loaded, and highlights it.
  func showFocus(_ proxy: ScrollViewProxy) {
    guard let focus = store.focusedMessage, focus.botId == bot.id,
      store.transcript?.messages.contains(where: { $0.id == focus.messageId }) == true
    else { return }
    jumpToLatestTask?.cancel(); jumpToLatestTask = nil
    store.focusedMessage = nil
    scroll.beginFocus(messageId: focus.messageId)
    highlight(focus.messageId)
    // At the top, as the transcript's scroll position holds its top row: a centered message drifted
    // out of a short, keyboard-sized view when a later layout pass restored that position.
    Task { @MainActor in scrollToMessage(focus.messageId, anchor: .top, proxy: proxy) }
  }

  /// Outlines a message for a moment. Meanwhile a page of history added above keeps it in view.
  func highlight(_ id: String) {
    highlightTask?.cancel()
    let epoch = scroll.botEpoch
    highlighted = id
    if scroll.mode.heldMessageId != id {
      scroll.holdFocus(messageId: id)
    }
    highlightTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2.5))
      guard !Task.isCancelled, scroll.botEpoch == epoch else { return }
      scroll.releaseFocus(messageId: id)
      resumeFollowingIfAtEnd()
      guard highlighted == id else { return }
      if reduceMotion { highlighted = nil } else { withAnimation(.easeOut(duration: 0.4)) { highlighted = nil } }
    }
  }

  /// Brings the first card waiting on the person into view, as the composer's status dock asks.
  func showAttention(_ proxy: ScrollViewProxy) {
    jumpToLatestTask?.cancel(); jumpToLatestTask = nil
    store.attentionScrollRequest = nil
    let target = store.conversation?.attention?.first.map { "attention-" + $0.id }
      ?? store.conversation?.confirmations?.first.map { "confirmation-" + $0.id }
    guard let target else { return }
    scroll.startReading()
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo(target, anchor: .top) } else { withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo(target, anchor: .top) } }
    }
  }

  func openingCardMoved(_ metrics: OpeningCardMetrics?, _ target: String, _ proxy: ScrollViewProxy) {
    guard scroll.mode.openingCardTarget == target, let metrics else { return }
    // All values come from one layout pass. Only landing at the top or the true end
    // completes placement; a card fitting a stale viewport can cancel the scroll too early.
    if abs(metrics.top) <= 1 || metrics.contentEnd <= metrics.viewport + 1 {
      scroll.finishOpeningCard(atBottom: metrics.contentEnd - metrics.viewport < 100)
    } else { placeOpeningCard(proxy) }
  }

  func placeOpeningCard(_ proxy: ScrollViewProxy) {
    guard let target = scroll.mode.openingCardTarget else { return }
    Task { @MainActor in
      guard scroll.mode.openingCardTarget == target else { return }
      proxy.scrollTo(target, anchor: .top)
    }
  }

  /// Waits for the layout pass that changed the content, then shows its end — never interrupting
  /// an active user touch/drag on the scroll view. While opening, overshot, or far from the bottom,
  /// delegates to `settleAtLatest` so `LazyVStack` materializes the real last turn before landing.
  func scrollToLatest(_ proxy: ScrollViewProxy) {
    guard scroll.mode.isFollowing, !bookkeeping.userInteracting else { return }
    if jumpToLatestTask != nil { return }
    let end = viewportHeight > 0 && bookkeeping.content.height > 0
      ? bookkeeping.endPosition(viewport: viewportHeight)
      : nil
    if !scroll.placed || end == .pastEnd || end == .away {
      settleAtLatest(proxy, restart: false)
      return
    }
    Task { @MainActor in
      guard scroll.mode.isFollowing, !bookkeeping.userInteracting else { return }
      if visibleMessage != nil { visibleMessage = nil }
      proxy.scrollTo("latest", anchor: .bottom)
    }
  }

  /// Materializes the last turn in `LazyVStack` (only when unmeasured, far away, or overshot past
  /// the real end) and settles onto `"latest"` across layout frames until `TranscriptEnd` reports
  /// `.atEnd`. When already flush at `.atEnd`, exits immediately without a downward hop.
  func settleAtLatest(_ proxy: ScrollViewProxy, restart: Bool) {
    guard scroll.mode.isFollowing, !bookkeeping.userInteracting else { return }
    if !restart && jumpToLatestTask != nil { return }
    jumpToLatestTask?.cancel()
    jumpToLatestTask = nil
    if visibleMessage != nil { visibleMessage = nil }
    runJumpToLatest(proxy, glide: false, holdAnchor: false)
  }

  /// Runs a jump or settle to `"latest"` inside `jumpToLatestTask` so `.scrollPosition(id:)` clears
  /// before `proxy.scrollTo` runs, optional short-trip glides verify their landing afterward, and
  /// any user drag cancels the task immediately via `OnDrag`.
  func runJumpToLatest(_ proxy: ScrollViewProxy, glide: Bool, holdAnchor: Bool) {
    let epoch = scroll.botEpoch
    let token = UUID()
    bookkeeping.settleToken = token
    jumpToLatestTask = Task { @MainActor in
      defer { if bookkeeping.settleToken == token { jumpToLatestTask = nil } }
      await Task.yield()
      let stillActive = { holdAnchor ? scroll.mode.pinsSentAnchor : scroll.mode.isFollowing }
      guard !Task.isCancelled, scroll.botEpoch == epoch, stillActive(), !bookkeeping.userInteracting else { return }
      if visibleMessage != nil { visibleMessage = nil }

      var scrolledOnce = false
      if glide {
        withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("latest", anchor: .bottom) }
        scrolledOnce = true
        // Timer: waits for the 0.3s glide animation before verifying the transcript reached the end.
        try? await Task.sleep(for: .milliseconds(340))
        guard !Task.isCancelled, scroll.botEpoch == epoch, stillActive(), !bookkeeping.userInteracting else { return }
        if viewportHeight > 0, bookkeeping.content.height > 0,
          bookkeeping.endPosition(viewport: viewportHeight) == .atEnd
        {
          if !scroll.atEnd { scroll.atEnd = true }
          if !holdAnchor && scroll.needsReachedLatest { scroll.reachedLatest() }
          return
        }
      }

      for step in 0..<12 {
        if step > 0 {
          // Timer: waits roughly two display frames for LazyVStack row measurement to settle.
          try? await Task.sleep(for: .milliseconds(32))
        }
        guard !Task.isCancelled, scroll.botEpoch == epoch, stillActive(), !bookkeeping.userInteracting else { return }
        if visibleMessage != nil { visibleMessage = nil }

        let measured = viewportHeight > 0 && bookkeeping.content.height > 0
        let end = measured ? bookkeeping.endPosition(viewport: viewportHeight) : nil
        if (scrolledOnce || step >= 1), end == .atEnd {
          if !scroll.atEnd { scroll.atEnd = true }
          if !holdAnchor && !scroll.placed && store.conversation != nil && !scroll.earlierEdgeVisible { scroll.placed = true }
          if !holdAnchor && scroll.needsReachedLatest { scroll.reachedLatest() }
          return
        }

        let remaining = measured ? bookkeeping.remainingToEnd(viewport: viewportHeight) : 0
        if !holdAnchor,
          TranscriptEnd.shouldTargetLastTurn(step: step, end: end, remaining: remaining, viewport: viewportHeight),
          let lastTurn = store.turns.last?.id
        {
          proxy.scrollTo(lastTurn, anchor: .bottom)
        } else {
          proxy.scrollTo("latest", anchor: .bottom)
        }
        scrolledOnce = true
      }

      if !holdAnchor, viewportHeight > 0, bookkeeping.content.height > 0 {
        let end = bookkeeping.endPosition(viewport: viewportHeight)
        if end.isAtLatest && !scroll.placed && store.conversation != nil && !scroll.earlierEdgeVisible {
          scroll.placed = true
        }
      }
    }
  }

  func jumpToLatest(_ proxy: ScrollViewProxy) {
    jumpToLatestTask?.cancel()
    jumpToLatestTask = nil
    // Clear `.scrollPosition(id:)` before programmatic scrolling so SwiftUI does not re-pin
    // the ScrollView back to the old top turn on the state update that hides the jump pill.
    if visibleMessage != nil { visibleMessage = nil }
    let hasAnchorRoom = anchorRoom > 0
    scroll.beginJumpToLatest(anchorRoomOpen: hasAnchorRoom, now: Date())
    // A short placed trip glides; a long or unplaced one jumps rather than scrolling through pages
    // of unmeasured history. Both verify the landing and settle onto `"latest"` if needed.
    let remaining = bookkeeping.remainingToEnd(viewport: viewportHeight)
    let glide = remaining >= 0 && remaining < viewportHeight * 3 && !reduceMotion && scroll.placed
    runJumpToLatest(proxy, glide: glide, holdAnchor: hasAnchorRoom)
    saveReadPosition()
  }

  func loadEarlier(_ proxy: ScrollViewProxy) {
    // Hold the reader's current turn (never a day divider that shifts onto the new page) in view
    // after prepending earlier history into `LazyVStack`, and block chained auto-loads until the
    // scroll position has settled off the top edge.
    let anchor = visibleMessage.flatMap { id in store.turns.contains { $0.id == id } ? id : nil } ?? store.turns.first?.id
    let epoch = scroll.beginLoadEarlier()
    Task { @MainActor in
      defer { scroll.endLoadEarlier(epoch: epoch) }
      let result = await store.loadEarlier()
      scroll.applyLoadEarlier(result, epoch: epoch)
      guard result == .loaded, scroll.botEpoch == epoch, !scroll.mode.isFollowing else { return }
      // A message just opened from find or search stays in view as history pages in above it.
      // Otherwise restore the turn that was at the top before the page arrived so `LazyVStack`
      // does not jump past the newly prepended turns.
      if let held = scroll.mode.heldMessageId {
        scrollToMessage(held, anchor: .top, proxy: proxy)
      } else if let anchor {
        for _ in 0..<2 {
          await Task.yield()
          guard scroll.botEpoch == epoch, !scroll.mode.isFollowing else { return }
          proxy.scrollTo(anchor, anchor: .top)
        }
      }
      try? await Task.sleep(for: .milliseconds(150))
    }
  }
}

/// The routine-run undo toast in the transcript's bottom stack, with the same timing and
/// announcement as home's toast, so it can sit under the jump pill instead of beneath it. The
/// caller plays Undo's haptic, since this view leaves on the same tap.
struct TranscriptUndoToast: View {
  var toast: UndoToast
  @Binding var queue: UndoQueue
  var undo: (UndoToast.Change) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
  var body: some View {
    UndoToastView(toast: toast, undo: { if let change = queue.undo(toast.id) { undo(change) } },
      dismiss: { queue.expire(toast.id) })
      .endsWithTheAccount($queue)
      .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
      .task(id: toast.id) {
        AccessibilityNotification.Announcement(toast.announcement(voiceOver: voiceOver)).post()
        // Timer: the toast's undo window.
        try? await Task.sleep(for: UndoToast.duration(voiceOver: voiceOver))
        if !Task.isCancelled { queue.expire(toast.id) }
      }
  }
}

/// A conversation row. Tool calls and reasoning render in the turn's groups, not here.
struct MessageView: View {
  var message: Message
  var continued = false
  /// False for a reply part that another part of the same reply follows, which has no time of its own.
  var endsRun = true
  /// The time shown under the message. Nil takes the message's own.
  var when: String? = nil
  /// Set while the person's sent message is on its way: faint while sending, with its progress
  /// in place of the time.
  var delivery: SentEcho.Status? = nil
  /// The files this reply's turn produced, shown as chips under it.
  var replyFiles: [Artifact]? = nil
  @Environment(\.transcriptRecipient) private var recipient
  @Environment(\.transcriptUserId) private var userId
  @Environment(\.transcriptSharedChat) private var sharedChat
  @Environment(\.transcriptOwnRows) private var ownRows
  @Environment(\.foundMessage) private var foundMessage
  @Environment(\.findPassageTarget) private var findTarget
  @Environment(\.sentAnchor) private var sentAnchor
  @Environment(\.chatBubbles) private var chatBubbles
  @Environment(\.ownBubbleFill) private var ownBubbleFill
  /// Only words a person sent sit in the person's bubble. A scheduled delivery reads flat at the full
  /// width, labeled at the leading edge, as on the web.
  private var bubble: Bool { message.role == "user" && !message.isAgentExchange && !scheduled }
  /// The solid fill, which applies only to the signed-in person's own words, never another member's.
  private var solidFill: Color? { bubble && own && label.isEmpty ? ownBubbleFill : nil }
  private var scheduled: Bool { message.presentationOrigin?.kind == "scheduled" && !message.isInternalActivity }
  /// The person's own words, which sit on the right with their time beneath.
  private var own: Bool { message.role == "user" && !scheduled && !message.isInternalActivity }
  /// An assistant answer in the bubbles style. Progress lines, activity and agent exchanges stay flat.
  private var replyBubbles: Bool {
    chatBubbles && message.role == "assistant" && !message.isProgressLine && !message.isAgentExchange
      && !message.isInternalActivity && !message.isToolActivity
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if bubble {
        // A person's bubble sits at the trailing edge, with any name above it on that side.
        if !continued && !label.isEmpty {
          Text(label).font(.caption.weight(.semibold)).foregroundStyle(Palette.messageMetadata)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        PersonBubble(solid: solidFill, found: foundMessage == message.id) {
          VStack(alignment: .leading, spacing: 10) { content }.padding(.vertical, 10).padding(.horizontal, 14)
        }
      } else {
        VStack(alignment: .leading, spacing: 10) {
          if !continued && !message.isAgentExchange && !label.isEmpty {
            Text(label).font(.caption.weight(.semibold)).foregroundStyle(Palette.messageMetadata)
          }
          content
        }
          .overlay { if foundMessage == message.id { RoundedRectangle(cornerRadius: 14).stroke(Palette.accent, lineWidth: 2) } }
      }
      if own && message.steered == true {
        Text("Added to the current task").font(.caption).foregroundStyle(Palette.messageMetadata)
          .frame(maxWidth: .infinity, alignment: .trailing).accessibilityIdentifier("steeredLabel")
      }
      if showsMeta && !message.isProgressLine {
        MessageMetaRow(message: message, own: own, when: endsRun ? when ?? message.createdAt : nil, delivery: delivery,
          actions: (message.role == "assistant" && !message.isInternalActivity || own) && !message.id.hasSuffix("-inflight")
            && !message.text.isEmpty)
      }
    }
      .modifier(SendingMessage(delivery: delivery, solid: solidFill != nil))
      .background {
        if sentAnchor == message.id { SentAnchorTracker(id: message.id) }
      }
      .modifier(ReplyActions(message: message))
      .modifier(DraggableReplyText(message: message))
      .accessibilityElement(children: .contain)
      // Names the row, so a UI test can tell a streamed reply from its saved copy.
      .accessibilityIdentifier("message-" + message.id)
  }
  @ViewBuilder private var content: some View {
    if let findTarget, findTarget.id == message.id, let passage = selectedPassage(findTarget), let index = passage.block,
      !message.isAgentExchange && (!message.isReply || ReplyCards.parse(message.text).allSatisfy({ $0.markdown != nil })) {
      ForEach(Array(FindMatches.blocks(message).enumerated()), id: \.offset) { position, block in
        if position == index {
          FindPassageView(passage: passage, target: findTarget, block: block)
        } else { MarkdownBlockView(block: block, listDepth: 0) }
      }.markdownLinks()
    } else if message.isAgentExchange {
      let exchangePassage = findTarget.flatMap { $0.id == message.id ? selectedPassage($0) : nil }
      if let findTarget, let exchangePassage, exchangePassage.block == nil {
        FindPassageView(passage: exchangePassage, target: findTarget, block: nil)
      }
      AgentExchangeView(
        message: message,
        recipient: recipient,
        findPassage: exchangePassage?.block != nil ? exchangePassage : nil,
        findTarget: exchangePassage?.block != nil ? findTarget : nil)
    } else {
      if let findTarget, findTarget.id == message.id, let passage = selectedPassage(findTarget) {
        FindPassageView(passage: passage, target: findTarget, block: nil)
      }
      normalContent
    }
    ForEach(message.files ?? []) { FileAttachmentView(file: $0) }
    if let replyFiles, !message.id.hasSuffix("-inflight") { ReplyFilesView(artifacts: replyFiles) }
  }
  private func selectedPassage(_ target: FindMatches.Target) -> FindMatches.Passage? {
    let passages = FindMatches.passages(message, query: target.query)
    return passages.indices.contains(target.occurrence) ? passages[target.occurrence] : nil
  }
  @ViewBuilder private var normalContent: some View {
    if message.isAgentExchange {
      AgentExchangeView(message: message, recipient: recipient)
    } else if !message.isToolActivity {
      ReplyContentView(message: message, bubbles: replyBubbles ? endsRun : nil).modifier(ProgressLineStyle(on: message.isProgressLine))
    }
  }
  /// Replies and a person's own messages carry a time line. Streaming replies do not until they settle.
  private var showsMeta: Bool {
    !message.isAgentExchange && !message.isInternalActivity && !message.isToolActivity && message.role != "tool"
      && !message.id.hasSuffix("-inflight") && (message.role == "assistant" || message.role == "user")
  }
  /// A name goes above a message only where it tells the reader something: a scheduled prompt, or
  /// another member of the household. The person's own words and the assistant's replies need none.
  /// A person's message with no sender is theirs in a private chat, where they are the only member.
  /// In a shared one it could be anyone's, so it is labeled rather than passed off as theirs,
  /// unless it is a send of this person's own that the runtime saved without saying so (see `SentEcho.ownRows`).
  private var label: String { Self.label(for: message, userId: userId, sharedChat: sharedChat, ownRows: ownRows) }
  nonisolated static func label(for message: Message, userId: String?, sharedChat: Bool, ownRows: Set<String>) -> String {
    if message.presentationOrigin?.kind == "scheduled" && !message.isInternalActivity { return "Scheduled" }
    if message.isInternalActivity { return message.presentationOrigin?.title ?? message.activityGroup }
    switch message.role {
    case "assistant": return ""
    case "user":
      guard let sender = message.sender else { return sharedChat && !ownRows.contains(message.id) ? SentEcho.unknownSender : "" }
      return sender.id == userId ? "" : sender.name
    case "tool": return message.toolName.map(WorkTape.toolTitle) ?? "Tool"
    default: return message.role.capitalized
    }
  }
}

/// Allows dragging settled assistant replies out of WildBots into other iPad apps.
private struct DraggableReplyText: ViewModifier {
  var message: Message
  private var draggable: Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity
      && !message.isToolActivity && !message.id.hasSuffix("-inflight")
      && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  func body(content: Content) -> some View {
    if draggable {
      content.draggable(message.text) {
        Text(String(message.text.prefix(120)))
          .font(.footnote)
          .lineLimit(3)
          .padding(10)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
      }
    } else {
      content
    }
  }
}

/// A progress line reads as the assistant talking, in a quieter voice than its answer, as on the web.
private struct ProgressLineStyle: ViewModifier {
  var on: Bool
  func body(content: Content) -> some View {
    if on { content.font(.callout).foregroundStyle(Palette.muted) } else { content }
  }
}

/// A sent message rises into the transcript at once, faint until the runtime accepts it, as on the web.
private struct SendingMessage: ViewModifier {
  var delivery: SentEcho.Status?
  var solid: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// False only for the first frame of a message that appears on its way.
  @State private var risen: Bool
  init(delivery: SentEcho.Status?, solid: Bool) {
    self.delivery = delivery; self.solid = solid
    _risen = State(initialValue: delivery == nil)
  }
  func body(content: Content) -> some View {
    let rising = delivery != nil && !risen && !reduceMotion
    content
      .opacity(rising ? 0 : delivery == .sending ? PersonBubbles.sendingOpacity(solid: solid) : 1)
      .scaleEffect(rising ? 0.96 : 1, anchor: .bottomTrailing)
      .offset(y: rising ? 14 : 0)
      .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: delivery)
      .onAppear {
        guard !risen else { return }
        if reduceMotion { risen = true } else { withAnimation(.spring(duration: 0.38, bounce: 0.3)) { risen = true } }
      }
  }
}

/// A message between assistants, as the web's AgentExchange shows it.
struct AgentExchangeView: View {
  var message: Message
  var recipient: String
  var botId: String? = nil
  var findPassage: FindMatches.Passage? = nil
  var findTarget: FindMatches.Target? = nil
  @Environment(AppStore.self) private var store
  var body: some View {
    let handoff = AgentHandoff(message: message)
    // A handoff to or from one of this person's assistants opens its chat; anyone else's is never named.
    let route = handoff.route(bots: store.bootstrap?.bots ?? [], currentBotId: botId ?? store.selectedBotId ?? "", recipient: recipient)
    let partner = route.partner
    VStack(alignment: .leading, spacing: 8) {
      AgentExchangeRouteView(route: route)
      Text("Bot message").font(.caption).foregroundStyle(Palette.muted)
      if let findPassage, let findTarget {
        FindPassageView(passage: findPassage, target: findTarget, block: .paragraph(findPassage.text))
      } else if let incoming = handoff.incoming {
        Text(incoming.body).textSelection(.enabled)
      } else if message.toolCall == nil {
        Text(message.text).textSelection(.enabled)
      } else {
        if !handoff.body.isEmpty { Text(handoff.body).textSelection(.enabled) }
      }
      if handoff.incoming == nil && message.toolCall != nil {
        DisclosureGroup(handoff.summary) {
          VStack(alignment: .leading, spacing: 8) {
            Text(handoff.response).font(.caption.monospaced()).textSelection(.enabled)
          }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
        }.font(.subheadline)
      }
      if let partner {
        Button("Open \(partner.name)'s chat") { Task { await store.select(partner.id) } }
          .font(.subheadline.weight(.semibold)).buttonStyle(.bordered).tint(Palette.accent)
          .accessibilityIdentifier("openExchangeChat.\(partner.id)")
      }
      if let time = message.createdAt { WhenText(value: time).font(.caption).foregroundStyle(Palette.muted) }
    }.padding(.horizontal, 16).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading)
      .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2) }
  }
}

struct AgentExchangeRoute {
  var sender: String
  var receiver: String
  var senderBot: Bot?
  var receiverBot: Bot?
  var partner: Bot?
  var id: String { "\(senderBot?.id ?? sender)\n\(receiverBot?.id ?? receiver)" }
}

struct AgentExchangeRouteView: View {
  var route: AgentExchangeRoute
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) {
        participant(route.sender, route.senderBot)
        Image(systemName: "arrow.right").foregroundStyle(Palette.muted).accessibilityHidden(true)
        participant(route.receiver, route.receiverBot)
      }
      VStack(alignment: .leading, spacing: 6) {
        participant(route.sender, route.senderBot)
        HStack(spacing: 6) { Image(systemName: "arrow.right").foregroundStyle(Palette.muted).accessibilityHidden(true); participant(route.receiver, route.receiverBot) }
      }
    }.font(.caption).accessibilityElement(children: .ignore).accessibilityLabel("\(route.sender) to \(route.receiver)")
  }
  private func participant(_ name: String, _ bot: Bot?) -> some View {
    HStack(spacing: 6) {
      if let bot { AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 28, name: name, botId: bot.id, forceReducedMotion: true).accessibilityHidden(true) }
      else { Image(systemName: "person.crop.circle.badge.questionmark").frame(width: 28, height: 28).foregroundStyle(Palette.muted).accessibilityHidden(true) }
      Text(name).bold().fixedSize(horizontal: false, vertical: true)
    }
  }
}

/// A consecutive run stays closed until requested, including while live messages append.
struct AgentExchangeGroupView<Content: View>: View {
  var messages: [Message]
  var recipient: String
  var botId: String? = nil
  @ViewBuilder var content: () -> Content
  @State private var expanded = false
  @Environment(AppStore.self) private var store
  @Environment(\.foundMessage) private var foundMessage
  var body: some View {
    if messages.count < 2 { content() }
    else {
      DisclosureGroup(isExpanded: $expanded) { content() } label: {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(routes, id: \.id) { AgentExchangeRouteView(route: $0) }
          HStack {
            Text("\(messages.count) bot messages").foregroundStyle(Palette.muted)
            if failed > 0 { Text("\(failed) failed").foregroundStyle(Palette.danger) }
            if messages.contains(where: { $0.toolCall?.status == "running" }) { Text("Sending…").foregroundStyle(Palette.muted) }
          }.font(.caption)
        }
      }.disclosureIdentifier("botMessages")
        .onChange(of: foundMessage, initial: true) { _, value in
          if messages.contains(where: { $0.id == value }) { expanded = true }
        }
    }
  }
  private var failed: Int { messages.filter { $0.toolCall?.status == "failed" }.count }
  private var routes: [AgentExchangeRoute] {
    var seen = Set<String>()
    return messages.map { AgentHandoff(message: $0).route(bots: store.bootstrap?.bots ?? [], currentBotId: botId ?? store.selectedBotId ?? "", recipient: recipient) }
      .filter { seen.insert($0.id).inserted }
  }
}

/// A tool call's detail, as the web's ToolCallDetail: identifiers and times, then the call's
/// arguments, result and error as preformatted text. A call the read sent as a preview reads itself
/// whole the first time it opens.
struct ToolActivityView: View {
  var message: Message
  var inspectedCall: InspectedToolCall? = nil
  @State private var expanded = false
  @State private var loader = ToolCallLoader()
  @Environment(\.transcriptConnected) private var connected
  @Environment(AppStore.self) private var store
  /// The call as shown: read whole once opened, else as the conversation read sent it.
  private var call: ToolCall? {
    message.toolCall.map { loader.whole ?? store.shownToolCall($0, messageId: message.id) }
  }
  var body: some View {
    DisclosureGroup(isExpanded: $expanded) {
      VStack(alignment: .leading, spacing: 8) {
        if let call { times(call) }
        if let load = loader.load { ToolCallNoteView(load: load) { loader.attempt += 1 } }
        if let arguments = call?.arguments { section("Arguments", arguments) }
        if let result { section("Result", result) }
        if let error = call?.error, !error.isEmpty { section("Error", error, danger: true) }
        if let waiting = Self.waiting(call, result: result, connected: connected) {
          Text(waiting).font(.footnote).foregroundStyle(Palette.secondaryText)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
    } label: {
      HStack {
        Label(WorkTape.toolTitle(message.displayToolName), systemImage: "wrench.and.screwdriver").font(.caption.bold())
        Spacer()
        if let call = message.toolCall {
          Text(Self.status(call.status, connected: connected)).font(.caption)
            .foregroundStyle(call.status == "failed" ? Palette.danger : Palette.secondaryText)
        }
      }
    }
    .id(message.toolCall.map { "tool-call-\($0.id)" } ?? "tool-message-\(message.id)")
    .onChange(of: inspectedCall, initial: true) { _, target in
      if let id = message.toolCall?.id, target?.callId == id { expanded = true }
    }
    .toolCallLoading(message.toolCall, messageId: message.id, open: expanded, loader: $loader)
  }
  /// The call's own result, or the text of a tool row that carries it.
  private var result: String? {
    call?.result ?? (message.toolResult.isEmpty ? nil : message.toolResult)
  }
  @ViewBuilder private func times(_ call: ToolCall) -> some View {
    LabeledContent("Call") { Text(call.id).font(.caption.monospaced()) }.font(.caption).textSelection(.enabled)
    if let date = call.startedAt, !When.format(date).isEmpty { LabeledContent("Started") { WhenText(value: date) }.font(.caption) }
    if let date = call.completedAt, !When.format(date).isEmpty { LabeledContent("Finished") { WhenText(value: date) }.font(.caption) }
  }
  private func section(_ title: String, _ text: String, danger: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title).font(.caption.bold()).accessibilityAddTraits(.isHeader)
      ToolOutputView(text: text, label: "\(title) for \(WorkTape.toolTitle(message.displayToolName))").font(.caption)
    }.foregroundStyle(danger ? Palette.danger : Color.primary)
  }
  static func status(_ status: String, connected: Bool) -> String {
    status == "running" ? connected ? "Running" : "Last seen running" : status == "failed" ? "Failed" : "Completed"
  }
  /// What a running call with no result yet is waiting for.
  static func waiting(_ call: ToolCall?, result: String?, connected: Bool) -> String? {
    guard call?.status == "running", result == nil else { return nil }
    return connected ? "Waiting for the result from the server." : "The current tool status will be checked when the server reconnects."
  }
}

/// Short results keep their natural height; long results scroll inside the receipt.
struct ToolOutputView: View {
  var text: String
  var label: String = "Tool output"
  @Environment(\.font) private var font
  @State private var contentHeight: CGFloat = 1
  var body: some View {
    ScrollView(.vertical) {
      Text(text).font((font ?? .body).monospaced()).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(GeometryReader { geometry in
          Color.clear.preference(key: ToolOutputHeight.self, value: geometry.size.height)
        })
    }
    .frame(height: min(contentHeight, 280))
    .scrollDisabled(contentHeight <= 280)
    .scrollBounceBehavior(.basedOnSize)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(label)
    .onPreferenceChange(ToolOutputHeight.self) { contentHeight = $0 }
  }
}

private struct ToolOutputHeight: PreferenceKey {
  static let defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// The working line's sentence, ported from the web conversation: one sentence that names the
/// current step while working and a plain verb for every other state. The line is hidden while
/// the chat shows a lost connection, which is the connection notice's news, not the assistant's.
enum ActivitySentence {
  static let actions: [ActivityState: String] = [
    .idle: "ready", .thinking: "thinking", .working: "working", .waiting: "waiting for approval",
    .blocked: "waiting for your input", .done: "done", .disconnected: "reconnecting",
    .failed: "having trouble", .interrupted: "stopped",
  ]
  static func text(name: String, state: ActivityState, detail: String?) -> String {
    let step = (detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: #"[.…]+$"#, with: "", options: .regularExpression)
    if state == .working && !step.isEmpty { return "\(name) is \(step.prefix(1).lowercased() + step.dropFirst())..." }
    // A state from a newer server has no web verb yet.
    guard let action = actions[state] else { return "\(name)'s status is unknown" }
    return "\(name) is \(action)..."
  }
}

/// A few things to ask first. Tapping one fills the message box, so it can be changed before sending.
enum ExampleRequest {
  static let all = [
    "What can you help me with?",
    "Help me plan my week.",
    "Ask me what you need to know to help me well.",
  ]
  /// Typed text is kept, with the example on its own paragraph after it, as on the web.
  static func draft(adding example: String, to text: String) -> String {
    let typed = String(text.reversed().drop(while: \.isWhitespace).reversed())
    return typed.isEmpty ? example : "\(typed)\n\n\(example)"
  }
}

/// A message between assistants. Incoming ones carry an envelope; outgoing ones are a
/// `message_bot` / `message_agent` call whose arguments name the target, as the web's AgentExchange reads them.
struct AgentHandoff {
  private static func isHandoffCall(_ message: Message) -> Bool {
    message.toolCall.map { isBotHandoffTool($0.name) } ?? false
  }
  /// The tool call can share a saved row with a normal reply. Its narration stays in chat.
  static func exchangeMessage(_ message: Message, origin: MessageOrigin?) -> Message? {
    let narration = message.role == "assistant" && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(message.files?.isEmpty ?? true))
    let handoff = isHandoffCall(message)
    let isExchange = message.isAgentExchange(origin: origin)
    if isExchange && !handoff {
      if message.toolCall != nil && !narration { return nil }
      var reply = message
      reply.toolCall = nil
      return reply
    }
    if isExchange && !narration { return message }
    guard handoff else { return nil }
    var exchange = message
    exchange.id = "agent-call:" + message.id
    exchange.role = "tool"
    exchange.text = ""
    exchange.files = nil
    exchange.origin = MessageOrigin(kind: "agent", visibility: "activity")
    return exchange
  }
  static func exchangeMessage(_ message: Message) -> Message? {
    exchangeMessage(message, origin: message.presentationOrigin)
  }
  static func displayMessages(_ messages: [Message], origins: [MessageOrigin?]) -> [(message: Message, origin: MessageOrigin?)] {
    var result: [(Message, MessageOrigin?)] = []
    result.reserveCapacity(messages.count)
    for (index, message) in messages.enumerated() {
      let origin = origins[index]
      let exchange = exchangeMessage(message, origin: origin)
      if let exchange, exchange.id != message.id {
        var narration = message
        narration.toolCall = nil
        result.append((narration, origin))
        result.append((exchange, exchange.origin))
        continue
      }
      if message.isAgentExchange(origin: origin), let call = message.toolCall, !isBotHandoffTool(call.name), var work = workMessage(message, origin: origin) {
        work.id = "agent-tool:" + message.id
        if let exchange { result.append((exchange, origin)) }
        result.append((work, work.presentationOrigin))
        continue
      }
      if let exchange {
        result.append((exchange, exchange.origin ?? origin))
      } else {
        result.append((message, origin))
      }
    }
    return result
  }
  static func displayMessages(_ messages: [Message]) -> [Message] {
    displayMessages(messages, origins: messages.map(\.presentationOrigin)).map(\.message)
  }
  /// Tools called while replying to a bot stay in the ordinary work fold.
  static func workMessage(_ message: Message, origin: MessageOrigin?) -> Message? {
    if message.isAgentExchange(origin: origin), let call = message.toolCall, !isBotHandoffTool(call.name) {
      var work = message
      work.role = "tool"
      work.text = ""
      work.origin = nil
      work.files = nil
      return work
    }
    return exchangeMessage(message, origin: origin) == nil ? message : nil
  }
  static func workMessage(_ message: Message) -> Message? {
    workMessage(message, origin: message.presentationOrigin)
  }
  var incoming: (name: String, body: String)?
  var target = "another assistant"
  var body = ""
  var summary: String
  var response: String
  var handle: String?
  var replyHandle: String?
  init(message: Message) {
    let envelope = message.agentEnvelope
    handle = message.presentationOrigin?.handle ?? envelope?.handle
    replyHandle = message.toolCall == nil ? handle : nil
    if let envelope { incoming = (envelope.name, envelope.body) }
    else if message.role == "user", let name = message.presentationOrigin?.name { incoming = (name, message.text) }
    if incoming == nil {
      if let name = message.presentationOrigin?.name { target = name }
      if let namedTarget = handoffTarget(from: message.toolCall?.arguments) { target = namedTarget }
      if let data = message.toolCall?.arguments?.data(using: .utf8),
        let arguments = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let value = arguments["message"] as? String
      {
        body = value
      }
    }
    summary = message.toolCall?.status == "running" ? "Sending message…" : message.toolCall?.status == "failed" ? "Delivery failed" : "View handoff and response"
    response = [message.toolCall?.error, message.toolCall?.result, message.text].compactMap { $0 }.first { !$0.isEmpty }
      ?? "Waiting for the server to report delivery."
  }
  func route(bots: [Bot], currentBotId: String, recipient: String) -> AgentExchangeRoute {
    let partner = MainAssistant.exchangePartner(target: incoming == nil ? replyHandle ?? target : nil, incomingName: incoming.map { handle ?? $0.name }, bots: bots, currentBotId: currentBotId)
    let current = bots.first { $0.id == currentBotId }
    let otherName = partner?.name ?? incoming?.name ?? target
    return AgentExchangeRoute(sender: incoming == nil ? recipient : otherName, receiver: incoming == nil ? otherName : recipient,
      senderBot: incoming == nil ? current : partner, receiverBot: incoming == nil ? partner : current, partner: partner)
  }
  static func runs(_ messages: [Message]) -> [[Message]] {
    var result: [[Message]] = []
    for message in displayMessages(messages) {
      if message.isAgentExchange, result.last?.first?.isAgentExchange == true { result[result.count - 1].append(message) }
      else { result.append([message]) }
    }
    return result
  }
}

/// Which reply to read out after a refresh, ported from the web's src/app/reply-announcement.ts.
struct ReplyWatch: Equatable {
  struct Heard: Equatable { var text: String; var turn: String? }
  /// The newest saved message already accounted for. Pages of older history never move it.
  var lastId: String?
  /// A reply that arrived while the assistant was still working: its last row, which may be the unsaved
  /// tail, the words of the saved rows before it, and the turn it belongs to.
  var waiting: Message?
  var waitingBefore: [String] = []
  var waitingTurn: String?
  /// An unsaved reply already read, or already there on load, until its saved rows arrive.
  var heard: Heard?
  private static func saved(_ message: Message) -> Bool { !message.id.hasSuffix("-inflight") }
  private static func speakable(_ message: Message) -> Bool {
    message.role == "assistant" && !message.isProgressLine && !message.isInternalActivity && message.interim != true && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.files?.isEmpty == false)
  }
  private static func words(_ message: Message) -> String {
    guard let files = message.files, !files.isEmpty,
      message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return message.text }
    return "\(files.count) file\(files.count == 1 ? "" : "s") ready"
  }
  private static func describeResult(_ text: String) -> String {
    let cards = ReplyCards.parse(text).flatMap { $0.cards ?? [] }
    if cards.isEmpty { return text.contains("wildbots-html") ? "Interactive view ready" : "Code block ready" }
    return cards.map { card in
      if let items = card.items {
        return "\(card.title) \(card.type), \(items.count) item\(items.count == 1 ? "" : "s")"
      }
      if let fields = card.fields {
        return "\(card.title), \(fields.count) question\(fields.count == 1 ? "" : "s") to answer"
      }
      return "\(card.title), \(card.type == "email" ? "email draft" : "calendar proposal")"
    }.joined(separator: ". ")
  }
  /// Streamed and saved copies of the same words separate them differently, so compare without whitespace.
  private static func bare(_ text: String) -> String { text.filter { !$0.isWhitespace } }
  /// What is left of a reply's parts after the last run of them that spells the words already read aloud.
  private static func after(heard: String, in parts: [String]) -> [String] {
    let words = bare(heard)
    for end in stride(from: parts.count, to: 0, by: -1) {
      for start in 0..<end where bare(parts[start..<end].joined()) == words { return Array(parts[end...]) }
    }
    return parts
  }
  static func next(_ watch: ReplyWatch, _ conversation: Conversation, baseline: Bool) -> (ReplyWatch, Message?) {
    let messages = conversation.messages
    func turn(at index: Int) -> String? { index < 0 ? nil : messages[...index].last { $0.role == "user" && $0.steered != true }?.id }
    let unsaved = messages.last.flatMap { !saved($0) && speakable($0) ? $0 : nil }
    let unsavedHeard = unsaved.map { Heard(text: words($0), turn: turn(at: messages.count - 1)) }
    let lastId = messages.last(where: saved)?.id
    let knownIndex = watch.lastId.flatMap { id in messages.firstIndex { $0.id == id } }
    if baseline || watch.lastId != nil && knownIndex == nil { return (ReplyWatch(lastId: lastId, heard: unsavedHeard), nil) }
    let known = knownIndex ?? -1
    let arrivedAt = messages.indices.last { $0 > known && saved(messages[$0]) && speakable(messages[$0]) }
    let arrived = arrivedAt.map { messages[$0] }
    let heard = watch.heard
    let newest = unsaved != nil ? messages.count - 1 : arrivedAt ?? -1
    let turnStart = messages.indices.last { $0 <= newest && messages[$0].role == "user" && messages[$0].steered != true } ?? -1
    let heldRow = watch.waiting.map { waiting in messages.first { $0.id == waiting.id } ?? waiting }
    var held: [String] = []
    if watch.waiting != nil, watch.waitingTurn == turn(at: newest) {
      held = watch.waitingBefore + (heldRow.map { saved($0) ? [words($0)] : [] } ?? [])
    }
    var parts: [String] = []
    if arrived != nil || unsaved != nil {
      let from = max(known, turnStart) + 1
      parts = held + (from <= newest ? messages[from...newest].filter { saved($0) && speakable($0) }.map(words) : [])
    }
    if unsaved == nil, let arrivedAt, let heard, turn(at: arrivedAt) == heard.turn {
      parts = after(heard: heard.text, in: parts)
      if parts.isEmpty { return (ReplyWatch(lastId: lastId), nil) }
    }
    let unread = unsaved.flatMap { words($0) != heard?.text || unsavedHeard?.turn != heard?.turn ? $0 : nil }
    var last: Message?, before: [String] = [], lastTurn = watch.waitingTurn
    if unsaved != nil { last = unread; before = parts; lastTurn = unsavedHeard?.turn }
    else if let arrived, let arrivedAt { last = arrived; before = Array(parts.dropLast()); lastTurn = turn(at: arrivedAt) }
    else { last = heldRow; before = watch.waitingBefore }
    if var last, ![.thinking, .working].contains(conversation.activity.state) {
      let next = ReplyWatch(lastId: lastId, heard: last.id == unsaved?.id ? unsavedHeard : heard)
      last.text = words(last)
      if !before.isEmpty { last.text = (before + [last.text]).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.joined(separator: "\n\n") }
      return (next, last)
    }
    return (ReplyWatch(lastId: lastId, waiting: last, waitingBefore: before, waitingTurn: last == nil ? nil : lastTurn, heard: heard), nil)
  }
  /// Markdown read aloud as written would spell out its symbols, so keep only the words.
  static func snippet(_ text: String) -> String {
    var plain = text
    for (pattern, template) in snippetRules {
      plain = pattern.stringByReplacingMatches(in: plain, range: NSRange(plain.startIndex..., in: plain), withTemplate: template)
    }
    plain = plain.trimmingCharacters(in: .whitespacesAndNewlines)
    if plain.isEmpty && (text.contains("```") || text.contains("~~~")) { plain = describeResult(text) }
    guard plain.count > 200 else { return plain }
    return String(plain.prefix(200)).trimmingCharacters(in: .whitespaces) + "…"
  }
  private static let snippetRules: [(NSRegularExpression, String)] = [
    (#"^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$"#, " "),
    (#"!?\[([^\]]*)\]\([^)]*\)"#, "$1"),
    (#"^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+"#, ""),
    (#"^\s*\|?[\s:|-]+\|[\s:|-]*$"#, " "),
    (#"[`*_~|]"#, ""),
    (#"\s+"#, " "),
  ].compactMap { pattern, template in
    (try? NSRegularExpression(pattern: pattern, options: .anchorsMatchLines)).map { ($0, template) }
  }
}

/// Which row is the sent message the transcript holds near the top, as the web follows it: the echo
/// under its request ID, then the copy the receipt names, which it waits for rather than taking
/// another row. Only while no receipt names one does it guess this person's newest message with the
/// sent words, so another member's newer message, or a scheduled one, never takes the anchor.
enum SendAnchor {
  /// Room below a sent message starting at `anchorTop` so it can reach the top of the viewport.
  static func room(viewport: CGFloat, contentEnd: CGFloat, anchorTop: CGFloat) -> CGFloat {
    max(0, viewport - (contentEnd - anchorTop) - 16)
  }
  static func resolve(_ messages: [Message], requestId: String, messageId: String?, text: String?, senderId: String?) -> String? {
    if messages.contains(where: { $0.id == requestId }) { return requestId }
    if let messageId { return messages.contains { $0.id == messageId } ? messageId : nil }
    let words = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !words.isEmpty else { return nil }
    return messages.last {
      $0.isHumanMessage && $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == words && ($0.sender == nil || $0.sender?.id == senderId)
    }?.id
  }
}


/// A scroll target inside the selected paragraph or code block. Keep the surrounding lines
/// separate so even a match below a long collapsed preview has its own layout position.
private struct FindPassageView: View {
  var passage: FindMatches.Passage
  var target: FindMatches.Target
  var block: MarkdownBlock?

  var body: some View {
    let text = passage.text, range = passage.range
    let before = text[..<range.lowerBound], after = text[range.upperBound...]
    let left = before.suffix(60).split(separator: "\n", omittingEmptySubsequences: false).last ?? ""
    let right = after.prefix(100).split(separator: "\n", omittingEmptySubsequences: false).first ?? ""
    let prefix = before.dropLast(left.count), suffix = after.dropFirst(right.count)
    VStack(alignment: .leading, spacing: 0) {
      if block != nil && !prefix.isEmpty {
        Text(verbatim: String(prefix.last == "\n" ? prefix.dropLast() : prefix))
      }
      Text(marked(left, text[range], right)).id(target)
        .accessibilityIdentifier("findPassage")
      if block != nil && !suffix.isEmpty {
        Text(verbatim: String(suffix.first == "\n" ? suffix.dropFirst() : suffix))
      }
    }.font(font).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
  }

  private var font: Font {
    if case .code? = block { return MarkdownCodeBlock.codeFont }
    return .body
  }

  private func marked(_ before: Substring, _ match: Substring, _ after: Substring) -> AttributedString {
    var marked = AttributedString(String(match))
    marked.backgroundColor = .yellow
    marked.foregroundColor = .black
    return AttributedString(String(before)) + marked + AttributedString(String(after))
  }
}
