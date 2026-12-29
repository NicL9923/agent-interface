import Combine
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import AVFAudio

/// The message box below a conversation, the web's Composer. Files can be picked, photographed,
/// pasted or dropped onto it; with a hardware keyboard, Return sends and Shift-Return starts a line.
struct ComposerView: View {
  var bot: Bot
  @Binding var focused: Bool
  /// Called when Send is pressed, so the transcript can follow the new message.
  var onSent: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ScaledMetric(relativeTo: .headline) private var sendGlyphSize = 18.0
  /// The attach and hide-keyboard glyphs, which grow with Dynamic Type up to the 44pt button's edge.
  @ScaledMetric(relativeTo: .title3) private var controlGlyphSize = 20.0
  @State private var voice = VoiceController()
  @State private var talk = TalkController()
  @Environment(SpeechController.self) private var speech: SpeechController?
  @State private var importFiles = false
  @State private var importPhotos = false
  @State private var takePhoto = false
  @State private var scanDocument = false
  @State private var photos: [PhotosPickerItem] = []
  @State private var discardConfirm = false
  @State private var stopsInFlight = Set<String>()
  private var stopping: Bool { stopsInFlight.contains(bot.id) }
  @State private var dropTargeted = false
  @State private var recall = PromptRecall()
  /// Undo for a queued message cancelled here. It lives outside the queue, which closes when empty.
  @State private var queueUndo = UndoQueue()
  /// A short line after a long paste became an attachment.
  @State private var pasteNotice: String?
  /// Return was pressed while the message waits for the review above, until the message or the review changes.
  @State private var returnRefused = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      StatusDock(botId: bot.id, discardConfirm: $discardConfirm)
      TalkPanel(talk: talk, name: bot.name)
      if let toast = queueUndo.current {
        TranscriptUndoToast(toast: toast, queue: $queueUndo) { change in
          Task { if let failure = await store.undo(change) { pasteNotice = failure } }
        }.frame(maxWidth: .infinity)
      }
      MessageQueuePanel(bot: bot, cancelled: { queueUndo.show($0) }) { focused = true }
      if store.selectedBotId == bot.id, store.draftReady, let other = store.draft.otherDraft, !store.sendingDraft {
        DraftChoice(botId: bot.id, scope: store.scope)
          .id("\(store.key(.draft, bot.id) ?? ""):\(other.revision ?? 0)")
      }
      card.fixedSize(horizontal: false, vertical: true)
    }.glassContainer(spacing: 8)
      .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 8)
      .frame(maxWidth: 752).frame(maxWidth: .infinity)
      .accessibilityElement(children: .contain).accessibilityIdentifier("composerArea")
      .onDrop(of: [.item], isTargeted: $dropTargeted) { providers in
        drop(providers)
        return true
      }
      .overlay { if dropTargeted { ComposerDropOverlay(botName: bot.name, unavailable: store.attachUnavailable(bot.id)) } }
      .modifier(ComposerPickers(
        bot: bot, importFiles: $importFiles, importPhotos: $importPhotos, takePhoto: $takePhoto,
        scanDocument: $scanDocument, photos: $photos, discardConfirm: $discardConfirm))
      .onAppear { configureVoice(); configureTalk() }
      // Talk belongs to one assistant and one sign-in: another one ends it.
      .onChange(of: bot.id) { _, _ in talk.end(); talk.dismiss(); configureTalk(); queueUndo.clear(); returnRefused = false }
      .onChange(of: store.scope) { _, _ in talk.end(); talk.dismiss(); configureTalk() }
      // Each sign-in has its own client; the one Talk was given ends with the last sign-in.
      .onChange(of: store.api.map(ObjectIdentifier.init)) { _, _ in configureTalk() }
      #if DEBUG
      .onChange(of: store.draftReady, initial: true) { _, ready in
        guard ready else { return }
        if ["composer-focused", "composer-ax-focused"].contains(DebugFixtures.captureSurvival ?? "") { focused = true }
        if ["composer-multiline", "composer-ax-focused"].contains(DebugFixtures.captureSurvival ?? "") {
          store.editComposer { $0.text = "Check the north gate.\nReview the battery history.\nCompare the other sensors.\nKeep the existing reminders.\nTell me what needs attention." }
        }
      }
      #endif
      .onChange(of: store.listenRequest, initial: true) { startRequestedRecording() }
      .onChange(of: store.attachmentSlots(bot.id)) { _, _ in store.scheduleAdditions() }
      .onChange(of: voiceDisabled) { startRequestedRecording() }
      .onChange(of: store.sendAwaitsReview) { returnRefused = false }
      .stopShortcut(bot: bot, canStop: canStop && !stopDisabled, stop: stop)
      // A recording belongs to one account's assistant; a new identity or server starts afresh.
      .onChange(of: store.voiceRecordingURL(botId: bot.id)) { _, _ in voice.cancel(); configureVoice() }
      .onChange(of: voiceDisabled) { _, disabled in
        if disabled && voice.state != .idle {
          if voice.recordingURL == store.voiceRecordingURL(botId: bot.id) { voice.preserveRecording(); voice.cancel() }
          else { voice.reset() }
        }
      }
      .onChange(of: scenePhase) { _, phase in
        // The microphone permission dialog is temporarily inactive too. Let its request finish.
        if phase == .background || phase == .inactive && voice.state == .recording { voice.preserveRecording() }
      }
      .onDisappear {
        talk.end()
        if voice.recordingURL == store.voiceRecordingURL(botId: bot.id) { voice.preserveRecording(); voice.cancel() }
        else { voice.reset() }
      }
      // Audio session notifications can arrive on any thread; the voice controller lives on the main actor.
      .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification).receive(on: DispatchQueue.main)) { event in
        if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
          voice.preserveRecording()
        }
      }
  }
  private var inputLineHeight: CGFloat {
    ComposerTextView.fittedHeight(fitted: 0, line: ComposerTextView.font(at: dynamicTypeSize).lineHeight, maximumLines: 1)
  }
  private var card: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !store.uploads.notice.isEmpty {
        AttachNoticeView(problems: store.uploads.notice) { store.uploads.notice = [] }
      }
      AttachmentTrayView(botId: bot.id)
      ComposerRowLayout(singleLine: inputLineHeight,
        forceStack: dynamicTypeSize.isAccessibilitySize || store.composerDraft.text.contains("\n")) {
        // One Liquid Glass surface: the card. Controls inside it are plain glyphs, never glass on glass.
        attachMenu
        input
        HStack(spacing: 4) {
          VoiceButtons(voice: voice, bot: bot, disabled: voiceDisabled || talk.live, beforeRecording: { speech?.cancel() })
          // Talking and typing do not mix, so the keyboard's button takes Talk's place while typing.
          if focused { hideKeyboardButton } else {
            TalkButton(talk: talk, bot: bot, capability: store.bootstrap?[capability: .liveVoice],
              busy: voice.state != .idle || voice.recording != nil, connected: store.connected, beforeStart: { speech?.cancel() })
          }
          if showStopAlongsideSend { secondaryStopButton }
          sendButton
        }.animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: focused)
      }
      Group {
        VoicePanel(voice: voice, disabled: voiceDisabled, bot: bot)
        footnotes
      }.padding(.horizontal, 14)  // In line with the message, clear of the card's round corners.
    }.padding(4).glassSurface(RoundedRectangle(cornerRadius: 26, style: .continuous))
  }
  private var input: some View {
    // While a message is on its way the transcript shows it, so the box reads empty and is
    // read-only until the server answers. It keeps focus, so the next message can start at once.
    ComposerTextView(
      text: Binding(
        get: { store.composerDraft.text },
        set: { text in DeviceActivity.shared.input(); returnRefused = false; store.editComposer { $0.text = text } }),
      label: "Message \(bot.name)", editable: store.draftReady, readOnly: store.sendingDraft, focused: $focused,
      onReturn: pressedReturn,
      onPasteImages: { images in Task { await store.uploads.attach(images: images, named: "Pasted image") } },
      onArrow: recallArrow, onPasteLongText: attachLongPaste, maximumLines: verticalSizeClass == .compact || dynamicTypeSize.isAccessibilitySize ? 3 : 6
    )
    .overlay(alignment: .topLeading) {
      if store.composerDraft.text.isEmpty {
        Text(placeholder).lineLimit(1).minimumScaleFactor(0.5).foregroundStyle(Palette.muted)
          .padding(.top, ComposerTextView.contentInsets.top)
          .padding(.leading, ComposerTextView.contentInsets.left)
          .padding(.trailing, ComposerTextView.contentInsets.right)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
    }
    .opacity(store.draftReady ? 1 : 0.6)
  }
  private var placeholder: String {
    ComposerControls.placeholder(
      sendingDraft: store.sendingDraft,
      // A narrow stored value, so streamed conversation updates never render the composer.
      waiting: store.waitingPlaceholder,
      active: store.active,
      queueOnlyActive: queueOnlyActive
    )
  }
  /// Always there while typing, so the keyboard can be put away without finding a spot to drag.
  private var hideKeyboardButton: some View {
    Button { focused = false } label: {
      Image(systemName: "keyboard.chevron.compact.down").font(.system(size: min(controlGlyphSize, 26))).frame(width: 44, height: 44)
        .contentShape(Circle())
    }.buttonStyle(TactilePressButtonStyle()).foregroundStyle(Palette.muted).accessibilityLabel("Hide keyboard").accessibilityIdentifier("hideKeyboard")
      .transition(.opacity)
  }
  private var attachMenu: some View {
    let unavailable = store.attachUnavailable(bot.id)
    return Menu {
      Button("Photo Library", systemImage: "photo.on.rectangle") { importPhotos = true }
      if UIImagePickerController.isSourceTypeAvailable(.camera) {
        Button("Take Photo", systemImage: "camera") { takePhoto = true }
      }
      if DocumentScannerPicker.isSupported {
        Button("Scan Document", systemImage: "doc.viewfinder") { scanDocument = true }
          .accessibilityIdentifier("composerScanDocument")
      }
      Button("Choose Files", systemImage: "folder") { importFiles = true }
    } label: {
      Image(systemName: "paperclip").font(.system(size: min(controlGlyphSize, 26))).frame(width: 44, height: 44)
        .contentShape(Circle())
        .contentShape(.hoverEffect, Circle()).hoverEffect(.highlight)
    }.accessibilityLabel("Attach images, PDFs, or text").accessibilityIdentifier("composerAttach")
      .accessibilityHint(unavailable ?? "You can also paste or drop them here.")
      .disabled(unavailable != nil)
  }
  private var secondaryStopButton: some View {
    let enabled = !stopDisabled
    return Button(action: stop) {
      Group {
        if stopping { ProgressView().tint(Palette.muted) }
        else { Image(systemName: "stop.fill").font(.system(size: min(sendGlyphSize, 24), weight: .semibold)) }
      }.frame(width: 44, height: 44)
        .foregroundStyle(enabled ? Palette.danger : Palette.muted)
        .background(enabled ? Palette.danger.opacity(0.14) : Palette.line, in: Circle())
        .overlay(Circle().strokeBorder(enabled ? Palette.danger.opacity(0.45) : Color.clear, lineWidth: 1))
        .contentShape(Circle())
    }.buttonStyle(TactilePressButtonStyle(scale: 0.92, pressedOpacity: 0.85)).disabled(!enabled)
      .accessibilityLabel("Stop response")
      .accessibilityHint(store.connectionReason ?? "")
      .accessibilityIdentifier("stopResponse")
  }
  private var canSendDraft: Bool { store.canSend && voice.state == .idle && voice.recording == nil }
  private var sendButton: some View {
    let enabled = stopOnly ? !stopDisabled : canSendDraft
    return Button {
      if stopOnly { stop() } else { send() }
    } label: {
      Group {
        if store.sending || store.pending != nil || (stopOnly && stopping) { ProgressView().tint(Palette.muted) }
        else { Image(systemName: stopOnly ? "stop.fill" : "arrow.up").font(.system(size: min(sendGlyphSize, 24), weight: .semibold)) }
      }.frame(width: 44, height: 44)
        .foregroundStyle(enabled ? Palette.raised(scheme) : Palette.muted)
        .background(enabled ? Palette.accent : Palette.line, in: Circle())
        .contentShape(Circle())
    }.buttonStyle(TactilePressButtonStyle(scale: 0.92, pressedOpacity: 0.85)).disabled(!enabled)
      .accessibilityLabel(
        ComposerControls.primaryActionLabel(
          stopOnly: stopOnly,
          active: store.active,
          queueOnlyActive: queueOnlyActive
        )
      )
      // The web's tooltip: why Send or Stop waits for the connection, said where VoiceOver is.
      .accessibilityHint(store.connectionReason ?? (sendAwaitsReview ? ComposerControls.notSentReview : ""))
      .accessibilityIdentifier("sendMessage")
  }
  @ViewBuilder private var footnotes: some View {
    if store.draft.awaitingRemote == true {
      Text("Draft on this device. Check the synced copy before sending when you reconnect.")
        .font(.caption).foregroundStyle(Palette.muted).accessibilityIdentifier("localOnlyDraft")
    }
    if let addition = store.additions.first(where: { $0.botId == bot.id && $0.source == .queue }),
      let problem = store.moveProblem(files: addition.attachments ?? [], botId: bot.id) {
      Text("Message kept for this draft. " + problem).font(.caption).foregroundStyle(Palette.attention)
    }
    if voice.state != .idle || voice.recording != nil {
      Text("Finish or discard dictation before sending.").font(.caption).foregroundStyle(Palette.muted)
    }
    if returnRefused && sendAwaitsReview {
      Text(ComposerControls.notSentReview).font(.caption).foregroundStyle(Palette.attention)
        .accessibilityIdentifier("sendAwaitsReview")
    }
    if let pasteNotice {
      Label(pasteNotice, systemImage: "doc.text").font(.caption).foregroundStyle(Palette.muted).accessibilityIdentifier("pasteNotice")
    }
    if store.uploads.activeBotId == bot.id && !store.uploads.items.contains(where: { $0.botId == bot.id }) {
      ProgressView("Uploading…").font(.caption)
    } else if store.draft.text.utf16.count > AppStore.maxMessageLength {
      Text("Messages can contain up to 50,000 characters.").font(.caption).foregroundStyle(Palette.danger)
    }
    // A loading draft already shows as a dimmed message box, and a send as its spinning button.
    if let reason = store.attachUnavailable(bot.id), reason != "Your draft is still loading.", reason != AppStore.attachWhileSending {
      Text(reason).font(.caption).foregroundStyle(Palette.muted)
    }
    if !store.supports(.chat, for: bot) {
      Text(store.reason(.chat)).font(.caption).foregroundStyle(Palette.muted)
    }
  }
  private var sendAwaitsReview: Bool { store.sendAwaitsReview && hasContent }
  private var hasContent: Bool {
    !store.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !store.draft.attachments.isEmpty
  }
  // An in-flight send keeps its spinning send button even if the draft is cleared meanwhile.
  private var stopOnly: Bool { ComposerControls.stopOnly(active: store.active, sending: store.sending, hasContent: hasContent) }
  private var showStopAlongsideSend: Bool {
    ComposerControls.showStopAlongsideSend(active: store.active, sending: store.sending, hasContent: hasContent)
  }
  private var canStop: Bool { stopOnly || showStopAlongsideSend }
  private var queueOnlyActive: Bool {
    ComposerControls.queueOnlyActive(
      active: store.active,
      supportsSteering: store.supports(.steering, for: bot),
      supportsQueue: store.supports(.queueManagement, for: bot)
    )
  }
  private var stopDisabled: Bool { stopping || !store.connected || !store.supports(.stop, for: bot) }
  /// Local dictation needs an editable draft. Only live Talk requires a connection.
  private var voiceDisabled: Bool {
    !store.draftReady || store.pending != nil || store.sending || store.sessionExpired
  }
  /// The Talk to assistant control opened this chat: live Talk where the server offers it, otherwise a
  /// voice message. A kept recording waits for review instead, and a request that cannot start
  /// soon lapses.
  private func startRequestedRecording() {
    guard let request = store.listenRequest, request.botId == bot.id else { return }
    guard request.fresh(), request.scope == store.scope, voice.recording == nil, voice.state == .idle, !talk.live
    else { store.listenRequest = nil; return }
    guard !voiceDisabled else { return }
    store.listenRequest = nil
    speech?.cancel()
    if store.connected && store.supports(.liveVoice) {
      configureTalk()
      talk.start()
    } else {
      Task { await voice.startRecording() }
    }
  }
  private func configureTalk() {
    talk.api = store.api
    talk.botId = bot.id
    talk.botName = bot.name
  }
  /// Steps through earlier messages from an empty composer. Never while a message is on its way:
  /// until it settles, the draft is told apart from its send only by its text.
  private func recallArrow(_ up: Bool) -> Bool {
    guard store.draftReady, !store.sending, !store.sendingDraft, store.selectedBotId == bot.id else { recall.reset(); return false }
    let userId = store.bootstrap?.user.id
    let othersCanWrite = bot.othersCanWrite
    let text = store.composerDraft.text
    // The conversation is read only when recall starts, so streamed replies never render the composer.
    guard let next = recall.arrow(up: up, text: text, messages: {
      PromptRecall.ownMessages(store.conversation?.messages ?? [], userId: userId, othersCanWrite: othersCanWrite, ownRows: store.ownRows)
    })
    else { return false }
    if next != text { store.editComposer { $0.text = next } }
    return true
  }
  /// A paste of 32 KiB or more goes through the upload queue as a text file, like any other file.
  private func attachLongPaste(_ text: String) {
    let botId = bot.id
    Task {
      guard store.selectedBotId == botId else { return }
      do {
        let url = try LargePaste.file(text)
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        await store.uploads.attach(urls: [url])
        guard store.uploads.notice.isEmpty else { return }
        pasteNotice = LargePaste.notice
        AccessibilityNotification.Announcement(LargePaste.notice).post()
      } catch { store.report(error) }
    }
  }
  private func pressedReturn() {
    if canSendDraft { send(); return }
    guard sendAwaitsReview else { return }
    returnRefused = true
    AccessibilityNotification.Announcement(ComposerControls.notSentReview).post()
  }
  private func send() {
    guard canSendDraft else { return }
    recall.reset()
    pasteNotice = nil
    // The message shows in the transcript at once, so the transcript follows it now. The box keeps
    // focus, as on the web, so the next message can start as soon as this one settles.
    onSent()
    Task { await store.send() }
  }
  private func stop() {
    let target = bot.id, scope = store.scope
    guard stopsInFlight.insert(target).inserted else { return }
    Task {
      defer { stopsInFlight.remove(target) }
      do {
        guard try await store.stopWork(target), store.scope == scope, store.selectedBotId == target else { return }
        store.buzz(.stopped)
        await store.refreshConversation()
      } catch {
        guard store.scope == scope, store.selectedBotId == target else { return }
        store.buzz(.failed); store.report(error)
      }
    }
  }
  private func configureVoice() {
    voice.api = store.api
    voice.botId = bot.id
    voice.restoreRecording(from: store.voiceRecordingURL(botId: bot.id))
    let botId = bot.id
    let target = store
    let scope = store.scope
    voice.serverAvailable = { [weak target] in target?.connected == true && target?.scope == scope }
    voice.onTranscript = { [weak target] text in _ = target?.appendTranscript(text, botId: botId, scope: scope) }
  }
  private func drop(_ providers: [NSItemProvider]) {
    let scope = store.scope
    let botId = bot.id
    Task {
      let dropped = await DroppedItems.load(providers)
      defer { dropped.cleanUp() }
      guard scope == store.scope, store.selectedBotId == botId else { return }
      if !dropped.text.isEmpty, store.draftReady {
        store.editComposer { $0.text += ($0.text.isEmpty ? "" : "\n") + dropped.text.joined(separator: "\n") }
      }
      if !dropped.images.isEmpty { await store.uploads.attach(images: dropped.images, named: "Pasted image") }
      if !dropped.files.isEmpty { await store.uploads.attach(urls: dropped.files) }
    }
  }
}

/// Read both complete copies before choosing which one resumes syncing.
private struct DraftChoice: View {
  let botId: String
  let scope: String?
  @Environment(AppStore.self) private var store
  @State private var reviewing = false

  var body: some View {
    HStack {
      Text("Draft changed on another device. Sync paused.").font(.footnote)
      Spacer()
      Button(touch: "Compare drafts") { reviewing = true }
        .font(.subheadline.weight(.semibold))
        .accessibilityIdentifier("compareDrafts")
    }
    .padding(.horizontal, 8)
    .sheet(isPresented: $reviewing) {
      NavigationStack {
        let reviewed = store.draft
        if store.scope == scope, store.selectedBotId == botId, let other = reviewed.otherDraft {
          List {
            Text("Your choice replaces the other copy. Nothing will be sent.")
              .foregroundStyle(Palette.secondaryText).font(.subheadline)
            option("This device", text: reviewed.text, files: reviewed.attachments, useOther: false, reviewed: reviewed)
            option("Other device", text: other.text, files: other.attachments, useOther: true, reviewed: reviewed)
          }
          .navigationTitle("Choose a draft").navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Close") { reviewing = false } }
          }
        }
      }
    }
  }

  private func option(_ title: String, text: String, files: [FileRef], useOther: Bool, reviewed: Draft) -> some View {
    Section(title) {
      if !text.isEmpty { Text(verbatim: text).textSelection(.enabled) }
      if text.isEmpty && files.isEmpty { Text("Empty draft").foregroundStyle(Palette.secondaryText) }
      ForEach(files) { file in Label(file.name, systemImage: "paperclip").font(.subheadline) }
      Button(useOther ? "Use other draft" : "Keep this draft") {
        store.chooseDraft(reviewed, useOther: useOther, botId: botId, scope: scope)
        reviewing = false
      }
      .disabled(store.sending || store.pending != nil || store.uploads.items.contains { $0.botId == botId })
      .accessibilityIdentifier(useOther ? "useOtherDraft" : "keepThisDraft")
    }
  }
}

/// The pickers, camera and confirmation the composer presents.
private struct ComposerPickers: ViewModifier {
  var bot: Bot
  @Binding var importFiles: Bool
  @Binding var importPhotos: Bool
  @Binding var takePhoto: Bool
  @Binding var scanDocument: Bool
  @Binding var photos: [PhotosPickerItem]
  @Binding var discardConfirm: Bool
  @Environment(AppStore.self) private var store
  func body(content: Content) -> some View {
    content
      .photosPicker(isPresented: $importPhotos, selection: $photos, maxSelectionCount: UploadRules.maxAttachments, matching: .images)
      .onChange(of: photos) { _, selection in pick(selection) }
      .fullScreenCover(isPresented: $takePhoto) {
        let photoScope = store.scope
        let photoBotId = bot.id
        CameraPicker(isPresented: $takePhoto) { data in
          attach([data], from: photoScope, botId: photoBotId)
        }.ignoresSafeArea()
      }
      .fullScreenCover(isPresented: $scanDocument) {
        let scanScope = store.scope
        let scanBotId = bot.id
        DocumentScannerPicker(isPresented: $scanDocument) { result in
          attachScannedPDF(result, scope: scanScope, botId: scanBotId)
        }.ignoresSafeArea()
      }
      .fileImporter(isPresented: $importFiles, allowedContentTypes: UploadRules.pickerTypes, allowsMultipleSelection: true) { result in
        switch result {
        case .success(let urls): Task { await store.uploads.attach(urls: urls) }
        case .failure(let error): store.report(error)
        }
      }
      .confirmationDialog(
        "The message may still arrive. Its text goes back into the draft, so sending it again could deliver it twice.",
        isPresented: $discardConfirm, titleVisibility: .visible
      ) {
        Button("Discard and keep my text in the draft", role: .destructive) {
          store.discardUnconfirmedSubmission()
        }
      }
  }
  private func pick(_ selection: [PhotosPickerItem]) {
    guard !selection.isEmpty else { return }
    let scope = store.scope
    let botId = bot.id
    Task {
      // Each photo streams to its own file; a full-size library photo is never held in memory whole.
      var files: [URL] = []
      for item in selection {
        if let picked = try? await item.loadTransferable(type: PickedPhoto.self) { files.append(picked.url) }
      }
      photos = []
      defer { PickedPhoto.discard(files) }
      guard scope == store.scope, store.selectedBotId == botId else { return }
      await store.uploads.attach(imageFiles: files, named: "Photo")
    }
  }
  /// New photos are named like the web's pasted images, for example "Photo 14.03.22.jpg".
  private func attach(_ images: [Data], from scope: String?, botId: String) {
    Task {
      guard scope == store.scope, store.selectedBotId == botId else { return }
      await store.uploads.attach(images: images, named: "Photo")
    }
  }
  /// Attaches a scanned multi-page PDF only if the initiating account and chat are still active.
  private func attachScannedPDF(_ result: Result<Data, Error>, scope: String?, botId: String) {
    Task {
      guard scope == store.scope, store.selectedBotId == botId else { return }
      switch result {
      case .failure(let error):
        store.report(error)
      case .success(let pdfData):
        let filename = ScannedDocumentPDF.filename()
        do {
          // A multi-page scan can be megabytes; it is written to disk off the main actor.
          let url = try await Task.detached(priority: .userInitiated) {
            try ScannedDocumentFile.write(pdfData, named: filename)
          }.value
          let directory = url.deletingLastPathComponent()
          defer { try? FileManager.default.removeItem(at: directory) }
          guard scope == store.scope, store.selectedBotId == botId else { return }
          await store.uploads.attach(urls: [url])
        } catch {
          if scope == store.scope { store.report(error) }
        }
      }
    }
  }
}

/// A photo library pick received as a file. Photos hands over a file that lasts only while the import
/// runs, so it is cloned into a private folder (a copy-on-write clone on APFS), which the composer
/// removes once the photo is staged for upload.
struct PickedPhoto: Transferable, Sendable {
  var url: URL
  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .image) { received in
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("picked-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let copy = directory.appendingPathComponent(received.file.lastPathComponent)
      do { try FileManager.default.copyItem(at: received.file, to: copy) } catch {
        try? FileManager.default.removeItem(at: directory)
        throw error
      }
      return PickedPhoto(url: copy)
    }
  }
  /// Removes each pick's private folder, with whatever staging left in it.
  static func discard(_ files: [URL]) {
    for file in files where file.deletingLastPathComponent().lastPathComponent.hasPrefix("picked-") {
      try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
  }
}

/// Writes a scanned PDF into its own temporary folder, which the caller removes after attaching it.
enum ScannedDocumentFile {
  nonisolated static func write(_ data: Data, named filename: String) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("scan-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent(filename)
    do {
      try data.write(to: url, options: [.atomic, .completeFileProtection])
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
    return url
  }
}

/// Every file from the last attempt that could not be attached, in one dismissible notice.
private struct AttachNoticeView: View {
  var problems: [String]
  var dismiss: () -> Void
  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        ForEach(problems, id: \.self) { Text($0) }
      }.frame(maxWidth: .infinity, alignment: .leading)
      Button(action: dismiss) {
        Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
      }.buttonStyle(TactilePressButtonStyle()).padding(.vertical, -10).padding(.trailing, -10)
        .accessibilityLabel("Dismiss")
    }.font(.footnote).foregroundStyle(Palette.danger).padding(10)
      .background(Palette.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
      .accessibilityElement(children: .contain).accessibilityIdentifier("attachNotice")
  }
}

/// Covers the composer while files are dragged over it, so it is obvious where to drop them.
private struct ComposerDropOverlay: View {
  var botName: String
  var unavailable: String?
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    VStack(spacing: 6) {
      Image(systemName: unavailable == nil ? "paperclip" : "exclamationmark.circle").font(.title2)
      Text(unavailable == nil ? "Drop to attach for \(botName)" : "Attachments are unavailable").font(.headline)
      Text(unavailable ?? "Images, PDFs, or text · up to \(UploadRules.formatBytes(UploadRules.maxBytes)) each")
        .font(.footnote).foregroundStyle(Palette.secondaryText)
    }.multilineTextAlignment(.center).padding().frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Palette.surface(scheme).opacity(0.94))
      .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(unavailable == nil ? Palette.accent : Palette.danger, style: StrokeStyle(lineWidth: 2, dash: [6])))
      .accessibilityHidden(true)
  }
}

/// What a drop carried: files to attach, images that exist only in memory, and dragged text.
struct DroppedItems {
  var files: [URL] = []
  var images: [Data] = []
  var text: [String] = []
  func cleanUp() { for url in files { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) } }

  /// On the main actor, where the drop delivered its providers; only their loaded values leave the callbacks.
  @MainActor static func load(_ providers: [NSItemProvider]) async -> DroppedItems {
    var result = DroppedItems()
    for provider in providers {
      // A text selection has no file name; it goes into the message, as in a browser.
      if provider.suggestedName == nil, provider.canLoadObject(ofClass: String.self),
        !provider.hasItemConformingToTypeIdentifier(UTType.image.identifier)
      {
        if let text = await loadText(provider) { result.text.append(text) }
        continue
      }
      guard let type = provider.registeredTypeIdentifiers.compactMap({ UTType($0) }).first(where: { $0.conforms(to: .data) })
      else { continue }
      // Photos arrive as HEIC and are converted, like a pasted image.
      if type.conforms(to: .image), ![UTType.png, .jpeg, .webP, .gif].contains(type) {
        if let data = await loadData(provider, type) { result.images.append(data) }
      } else if let url = await loadFile(provider, type) {
        result.files.append(url)
      }
    }
    return result
  }
  @MainActor private static func loadText(_ provider: NSItemProvider) async -> String? {
    await withCheckedContinuation { continuation in
      _ = provider.loadObject(ofClass: String.self) { value, _ in continuation.resume(returning: value) }
    }
  }
  @MainActor private static func loadData(_ provider: NSItemProvider, _ type: UTType) async -> Data? {
    await withCheckedContinuation { continuation in
      _ = provider.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in continuation.resume(returning: data) }
    }
  }
  /// The provided file lasts only for the callback, so it is copied, under the name it was dragged with.
  @MainActor private static func loadFile(_ provider: NSItemProvider, _ type: UTType) async -> URL? {
    let suggested = provider.suggestedName
    return await withCheckedContinuation { continuation in
      _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
        guard let url else { return continuation.resume(returning: nil) }
        var name = suggested ?? url.deletingPathExtension().lastPathComponent
        let ext = type.preferredFilenameExtension ?? url.pathExtension
        if URL(fileURLWithPath: name).pathExtension.isEmpty, !ext.isEmpty { name += "." + ext }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("drop-" + UUID().uuidString, isDirectory: true)
        let copy = directory.appendingPathComponent(name)
        do {
          try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
          try FileManager.default.copyItem(at: url, to: copy)
          continuation.resume(returning: copy)
        } catch {
          continuation.resume(returning: nil)
        }
      }
    }
  }
}

/// A captured photo handed to a background encode. The picker never touches the image again.
private struct CapturedPhoto: @unchecked Sendable { let image: UIImage }

/// The system camera, for Take Photo.
struct CameraPicker: UIViewControllerRepresentable {
  @Binding var isPresented: Bool
  var onCapture: (Data) -> Void
  func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    picker.delegate = context.coordinator
    return picker
  }
  func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let parent: CameraPicker
    init(_ parent: CameraPicker) { self.parent = parent }
    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      parent.isPresented = false
      guard let image = info[.originalImage] as? UIImage else { return }
      // JPEG encoding a full-resolution photo takes long enough to hitch the dismiss animation, so
      // it runs off the main thread and only the encoded bytes come back.
      let onCapture = parent.onCapture
      let photo = CapturedPhoto(image: image)
      Task { @MainActor in
        guard let data = await Task.detached(priority: .userInitiated, operation: {
          photo.image.jpegData(compressionQuality: 0.9)
        }).value else { return }
        onCapture(data)
      }
    }
    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.isPresented = false }
  }
}

/// Keeps the same text-view identity while arranging its fixed controls beside or below it.
private struct ComposerRowLayout: Layout {
  var singleLine: CGFloat
  var forceStack: Bool
  private struct Sizes {
    var width: CGFloat
    var lead: CGSize
    var input: CGSize
    var trail: CGSize
    var stacked: Bool
    var height: CGFloat { stacked ? input.height + max(lead.height, trail.height) + 4 : max(input.height, lead.height, trail.height) }
  }
  private func sizes(_ proposal: ProposedViewSize, _ subviews: Subviews) -> Sizes {
    let width = max(0, proposal.width ?? 320)
    let lead = subviews[0].sizeThatFits(.unspecified)
    let trail = subviews[2].sizeThatFits(.unspecified)
    let slot = max(0, width - lead.width - trail.width - 8)
    let inline = subviews[1].sizeThatFits(ProposedViewSize(width: slot, height: nil))
    let stacked = forceStack || slot < 120 || inline.height > singleLine + 1
    let input = stacked ? subviews[1].sizeThatFits(ProposedViewSize(width: width, height: nil)) : inline
    return Sizes(width: width, lead: lead, input: input, trail: trail, stacked: stacked)
  }
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let value = sizes(proposal, subviews)
    return CGSize(width: value.width, height: value.height)
  }
  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let value = sizes(ProposedViewSize(width: bounds.width, height: nil), subviews)
    let controlsY = bounds.maxY - max(value.lead.height, value.trail.height) / 2
    subviews[0].place(at: CGPoint(x: bounds.minX, y: controlsY), anchor: .leading, proposal: ProposedViewSize(value.lead))
    subviews[2].place(at: CGPoint(x: bounds.maxX, y: controlsY), anchor: .trailing, proposal: ProposedViewSize(value.trail))
    if value.stacked {
      subviews[1].place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: value.input.height))
    } else {
      subviews[1].place(at: CGPoint(x: bounds.minX + value.lead.width + 4, y: bounds.midY), anchor: .leading,
        proposal: ProposedViewSize(width: max(0, bounds.width - value.lead.width - value.trail.width - 8), height: value.input.height))
    }
  }
}

/// Pure rules for Composer Stop/Send visibility and active-turn wording, mirroring `src/app/Composer.tsx`.
enum ComposerControls {
  static let notSentReview = "Not sent. Check \"I've reviewed the task's last actions.\" above, then send."
  static func stopOnly(active: Bool, sending: Bool, hasContent: Bool) -> Bool {
    active && !sending && !hasContent
  }
  static func showStopAlongsideSend(active: Bool, sending: Bool, hasContent: Bool) -> Bool {
    active && !sending && hasContent
  }
  static func queueOnlyActive(active: Bool, supportsSteering: Bool, supportsQueue: Bool) -> Bool {
    active && !supportsSteering && supportsQueue
  }
  static func placeholder(sendingDraft: Bool, waiting: String?, active: Bool, queueOnlyActive: Bool) -> String {
    if sendingDraft { return "Sending…" }
    if let waiting { return waiting }
    if queueOnlyActive { return "Queue for next turn…" }
    return active ? "Guide…" : "Message…"
  }
  static func primaryActionLabel(stopOnly: Bool, active: Bool, queueOnlyActive: Bool) -> String {
    if stopOnly { return "Stop response" }
    if queueOnlyActive { return "Queue message" }
    return active ? "Send guidance" : "Send message"
  }
}
