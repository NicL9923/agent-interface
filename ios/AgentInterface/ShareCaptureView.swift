import SwiftUI
import UniformTypeIdentifiers

struct ShareCaptureView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State var capture: SharedCapture
  @State private var botId = ""
  @State private var busy = false
  @State private var error: String?
  /// Add was pressed while a message to this assistant was still unsettled; it continues then.
  @State private var waitingForSend = false
  @State private var confirmDiscard = false
  @State private var savedText = ""
  @State private var savedBotId = ""
  @State private var needsCaptureSave = false
  @State private var notice: String?
  @Environment(\.colorScheme) private var scheme
  static func addToDraftState(
    store: AppStore,
    botId: String,
    hasFiles: Bool,
    busy: Bool,
    waitingForSend: Bool
  ) -> (enabled: Bool, hint: String?) {
    let reachable = store.householdReachable && !store.sessionExpired
    let targetBot = store.bootstrap?.bots.first { $0.id == botId }
    let uploadsAllowed = !hasFiles || store.supports(.uploads, for: targetBot)
    let hint: String?
    if !reachable {
      hint = "Connect to add this. It stays saved here."
    } else if !uploadsAllowed {
      hint = "This assistant can't receive files."
    } else {
      hint = nil
    }
    let enabled = !botId.isEmpty && !busy && !waitingForSend && reachable && uploadsAllowed
    return (enabled, hint)
  }

  /// Reads a shared attachment's size and bytes off the main actor while enforcing the upload limit.
  nonisolated static func readSharedFile(at url: URL) async throws -> Data {
    try await Task.detached(priority: .userInitiated) {
      let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
      guard size <= ShareImage.maxUploadBytes else { throw CocoaError(.fileReadTooLarge) }
      let data = try Data(contentsOf: url)
      guard data.count <= ShareImage.maxUploadBytes else { throw CocoaError(.fileReadTooLarge) }
      return data
    }.value
  }

  /// Reads a shared attachment and uploads it only if the account, generation, selected assistant,
  /// and picker choice remain unchanged after the suspended read finishes.
  static func readAndUploadSharedFile(
    api: APIClient,
    store: AppStore,
    targetBotId: String,
    expectedScope: String,
    expectedGeneration: UUID,
    currentBotId: () -> String,
    name: String,
    url: URL,
    readFile: (URL) async throws -> Data = readSharedFile(at:)
  ) async throws -> FileRef {
    let data = try await readFile(url)
    guard store.generation == expectedGeneration,
      store.scope == expectedScope,
      store.selectedBotId == targetBotId,
      currentBotId() == targetBotId
    else {
      throw APIError(message: "The selected account or assistant changed. Review this draft again.", status: 409)
    }
    // The same rules as the composer: any text format goes as plain text.
    let mime = try UploadRules.prepare(
      name: name,
      mime: UploadRules.mime(of: url, contentType: nil),
      size: data.count
    ).mapError { APIError(message: $0.message, status: 400) }.get()
    return try await api.upload(botId: targetBotId, name: name, mime: mime, data: data)
  }

  nonisolated static func laterRetentionCopy(createdAt: Date, now: Date = Date()) -> String {
    let remaining = ShareInbox.lifetime - now.timeIntervalSince(createdAt)
    if remaining <= 0 {
      return "Saved drafts expire 7 days after sharing and are removed if you switch accounts. This draft is due to expire."
    }
    if remaining < 86_400 {
      return "Saved drafts expire in less than a day (7 days after sharing) and are removed if you switch accounts."
    }
    let days = Int(ceil(remaining / 86_400))
    return "Saved drafts expire in \(days) \(days == 1 ? "day" : "days") (7 days after sharing) and are removed if you switch accounts."
  }

  private var held: Bool { !botId.isEmpty && store.holdsAdditions(botId) }
  /// The share sheet already chose the assistant, and everything needed to add it is here.
  private var addsNow: Bool {
    capture.addsToDraft == true && !needsCaptureSave && botId == capture.botId
      && Self.addToDraftState(store: store, botId: botId, hasFiles: !capture.files.isEmpty, busy: busy, waitingForSend: waitingForSend).enabled
  }
  var body: some View {
    NavigationStack {
      Form {
        Section("Shared draft") {
          Picker("Assistant",selection:$botId) { Text("Choose an assistant").tag("");ForEach(store.bootstrap?.bots ?? []) { bot in Text(bot.name).tag(bot.id) } }.disabled(busy || waitingForSend || needsCaptureSave)
          TextEditor(text:$capture.text).frame(minHeight:120).accessibilityLabel("Shared text").disabled(busy || waitingForSend || needsCaptureSave)
          ForEach(capture.files,id:\.self) { Text($0) }
          Text("Add this to the assistant’s editable draft. Existing draft text and attachments are kept. Review before sending.").font(.footnote).foregroundStyle(Palette.secondaryText)
        }
        if let error { ErrorBanner(message:error) }
        if let notice { Text(notice).font(.footnote).foregroundStyle(Palette.secondaryText) }
        if waitingForSend { Text("Your last message to this assistant is still on its way. This is added to the draft once it settles.").font(.footnote).foregroundStyle(Palette.secondaryText) }
        let state = Self.addToDraftState(
          store: store,
          botId: botId,
          hasFiles: !capture.files.isEmpty,
          busy: busy,
          waitingForSend: waitingForSend
        )
        Section {
          Button("Add to draft") { Task { await importDraft() } }.disabled(!state.enabled)
          if let hint = state.hint { Text(hint).font(.footnote).foregroundStyle(Palette.secondaryText) }
        } footer: {
          Text(Self.laterRetentionCopy(createdAt: capture.createdAt))
            .font(.footnote)
            .foregroundStyle(Palette.secondaryText)
            .accessibilityIdentifier("shareRetentionNote")
        }
        Section { Button("Discard shared draft",role:.destructive) { confirmDiscard = true }.disabled(busy) }
        if busy { ProgressView("Adding to draft…") }
      }.scrollContentBackground(.hidden).background(Palette.surface(scheme))
      .navigationTitle("Review shared content").toolbar { ToolbarItem(placement:.cancellationAction) { Button("Later") { saveForLater() }.disabled(busy) } }
    }.interactiveDismissDisabled(busy || needsCaptureSave || capture.text != savedText || botId != savedBotId)
    .alert("Discard this shared draft?", isPresented: $confirmDiscard) {
      Button("Discard shared draft", role: .destructive) { ShareInbox.remove(capture); dismiss() }
      Button("Keep draft", role: .cancel) { }
    } message: { Text("The text and files you shared are deleted from this device.") }
    .onAppear {
      savedText = capture.text
      botId = store.bootstrap?.bots.contains(where:{$0.id==capture.botId}) == true ? capture.botId! : ""
      savedBotId = botId
      // The app stopped after taking this text or files but before saving the shortened share:
      // finish that save so nothing is imported or uploaded twice.
      var changed = false
      if store.sharedTextAdded(capture) {
        capture.text = ""
        changed = true
      }
      let remainingFiles = capture.files.filter { !store.sharedFileAdded(capture, fileName: $0) }
      if remainingFiles.count != capture.files.count {
        capture.files = remainingFiles
        changed = true
      }
      if changed {
        if capture.text.isEmpty && capture.files.isEmpty { ShareInbox.remove(capture); Task { dismiss() }; return }
        needsCaptureSave = true; notice = "Parts of this share were already added to the draft."
        do { try persist() } catch { self.error = "Could not update this shared draft. Keep this screen open and try again." }
      }
      #if DEBUG
      confirmDiscard = DebugFixtures.captureSurvival == "share-discard"
      #endif
    }
      .onChange(of: held) { _, held in if !held && waitingForSend { waitingForSend = false; Task { await importDraft() } } }
      .onChange(of: addsNow, initial: true) { _, ready in
        guard ready else { return }
        capture.addsToDraft = nil
        Task { await importDraft(onlyIntoEmptyDraft: true) }
      }
      .onChange(of: botId) { _, _ in waitingForSend = false }
  }
  private func persist() throws {
    guard store.scope == capture.scope else { throw APIError(message: "Sign in to the account that saved this draft.", status: 409) }
    try ShareInbox.save(capture)
    savedText = capture.text
    savedBotId = botId
    needsCaptureSave = false
  }
  private func saveForLater() {
    capture.botId = botId.isEmpty ? nil : botId
    capture.addsToDraft = nil
    do { try persist(); dismiss() }
    catch { self.error = !Utf16Limit.fits(capture.text, AppStore.maxMessageLength) ? "Shared text can contain up to 50,000 characters. Shorten it before saving." : "Could not save your edits. Keep this screen open and try Later again." }
  }
  private func importDraft(onlyIntoEmptyDraft: Bool = false) async {
    let targetBotId = botId
    let expectedGeneration = store.generation
    guard Utf16Limit.fits(capture.text, AppStore.maxMessageLength) else { error="Shared text can contain up to 50,000 characters. Shorten it before adding.";return }
    guard let api=store.api,let expectedScope=store.scope,expectedScope==capture.scope,ShareInbox.valid(capture),store.bootstrap?.bots.contains(where:{$0.id==targetBotId})==true else { error="Sign in to the account that saved this draft.";return }
    busy=true;defer { busy=false }
    if needsCaptureSave {
      do { try persist() } catch { self.error="Could not save the imported text update. Keep this screen open and try again."; return }
    }
    await store.select(targetBotId)
    guard store.generation==expectedGeneration,store.scope==expectedScope,store.selectedBotId==targetBotId,botId==targetBotId,store.draftReady else { error="Reconnect before importing this draft.";return }
    if onlyIntoEmptyDraft, !store.draft.text.isEmpty || !store.draft.attachments.isEmpty {
      notice = "That chat already has a draft. Choose Add to draft to add this to it."
      return
    }
    let stagedUploads = store.uploads.items.filter { $0.botId == targetBotId }.count
    guard DraftComposition.fits(
      existingText: store.draft.text,
      existingAttachmentCount: store.draft.attachments.count,
      addingText: capture.text,
      addingFileCount: capture.files.count,
      stagedUploads: stagedUploads
    ) else { error="The combined draft is too large. Keep up to 10 attachments and 50,000 characters.";return }
    do {
      if !capture.text.isEmpty {
        // Held with Siri's and notification text: it joins once a send on its way settles.
        capture.botId = targetBotId
        needsCaptureSave = true
        let accepted = try ShareInbox.transferText(&capture, hold: { store.holdShared($0, botId: targetBotId) }, save: { value in
          guard store.generation == expectedGeneration, store.scope == value.scope else { throw APIError(message: "Sign in to the account that saved this draft.", status: 409) }
          try ShareInbox.save(value)
        })
        if !accepted { needsCaptureSave = false; error="Sign in to the account that saved this draft.";return }
        savedText = capture.text; savedBotId = targetBotId; needsCaptureSave = false
      }
      // Files upload here, and wait in the inbox while a message is still on its way.
      while let name=capture.files.first {
        guard store.generation==expectedGeneration,store.scope==expectedScope,store.selectedBotId==targetBotId,botId==targetBotId else { throw APIError(message:"Return to this assistant to finish importing.",status:409) }
        if store.sharedFileAdded(capture, fileName: name) {
          needsCaptureSave = true
          capture.files.removeFirst()
          try persist()
          continue
        }
        if store.holdsAdditions(targetBotId) { waitingForSend = true; return }
        guard let url = ShareInbox.fileURLs(capture).first else { throw CocoaError(.fileReadTooLarge) }
        let file = try await Self.readAndUploadSharedFile(
          api: api,
          store: store,
          targetBotId: targetBotId,
          expectedScope: expectedScope,
          expectedGeneration: expectedGeneration,
          currentBotId: { botId },
          name: name,
          url: url
        )
        guard store.generation==expectedGeneration,store.scope==expectedScope,store.selectedBotId==targetBotId,botId==targetBotId else { throw APIError(message:"The selected account or assistant changed. Review this draft again.",status:409) }
        // Persist the draft and transfer marker BEFORE shrinking the inbox so a crash never loses the reference.
        guard store.addShared(file: file, botId: targetBotId, persistImmediately: true) else {
          if store.holdsAdditions(targetBotId) { waitingForSend = true; return }
          throw APIError(message: "The combined draft is too large. Keep up to 10 attachments and 50,000 characters.", status: 400)
        }
        store.recordSharedFile(capture.id, fileName: name)
        needsCaptureSave = true
        capture.files.removeFirst()
        try persist()
      }
      ShareInbox.remove(capture);dismiss()
      store.conversationRequest = UUID()
    } catch { self.error = needsCaptureSave ? "Could not save the imported draft update. Keep this screen open and try again." : error.localizedDescription }
  }
}
