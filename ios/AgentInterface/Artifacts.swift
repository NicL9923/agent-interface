import SwiftUI

/// Where a file opens from, as the web decides it (Artifacts.tsx `managedFileUrl` and `sourceUrl`).
enum FileLocation: Equatable {
  /// The app's authenticated file route, fetched and previewed in the app.
  case managed
  /// A file hosted elsewhere, opened in the browser.
  case external(URL)
  /// A reference with no address the app can open.
  case unsupported
}
extension FileRef {
  @MainActor var managedPath: String { "/api/files/\(APIClient.component(id))" }
  /// A missing URL or one naming this file's route on the app's own server is managed; any
  /// other http or https address without credentials is external.
  func location(origin: URL?) -> FileLocation {
    guard let raw = url, !raw.isEmpty else { return .managed }
    let resolved = origin.flatMap { URL(string: raw, relativeTo: $0)?.absoluteURL } ?? URL(string: raw)
    guard let resolved, let components = URLComponents(url: resolved, resolvingAgainstBaseURL: true) else { return .unsupported }
    let credentials = components.user != nil || components.password != nil
    if let origin, resolved.scheme == origin.scheme, resolved.host == origin.host, resolved.port == origin.port,
      components.path == "/api/files/" + id, components.query == nil, components.fragment == nil, !credentials
    { return .managed }
    guard ["http", "https"].contains(resolved.scheme?.lowercased() ?? ""), resolved.host?.isEmpty == false, !credentials
    else { return .unsupported }
    return .external(resolved)
  }
}

/// A file in the conversation and how it got there, as the web's Artifacts panel lists it.
struct Artifact: Identifiable, Equatable, Hashable {
  enum Source: String, Hashable { case generated = "Generated", shared = "Shared", artifact = "Artifact" }
  var file: FileRef
  var source: Source
  var messageId: String? = nil
  var id: String { file.id }
}
enum ArtifactKind: String, CaseIterable, Identifiable {
  case all, image, text, document, audio, video, other
  var id: String { rawValue }
  var label: String {
    switch self {
    case .all: "All types"
    case .image: "Images"
    case .text: "Text"
    case .document: "Documents"
    case .audio: "Audio"
    case .video: "Video"
    case .other: "Other files"
    }
  }
  var typeName: String {
    switch self {
    case .all, .other: "File"
    case .image: "Image"
    case .text: "Text"
    case .document: "PDF"
    case .audio: "Audio"
    case .video: "Video"
    }
  }
  private static let rasterTypes: Set<String> = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/bmp"]
  private static let textTypes: Set<String> = ["text/plain", "text/markdown", "text/csv", "application/json"]
  private static let audioTypes: Set<String> = [
    "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/x-wav", "audio/wave",
    "audio/webm", "audio/flac", "audio/m4a", "audio/x-m4a", "audio/aac", "audio/mp3",
  ]
  private static let videoTypes: Set<String> = ["video/mp4", "video/webm", "video/ogg", "video/quicktime"]
  /// Exact types only: HTML is not text and SVG is not an image, so neither previews as one.
  static func of(_ file: FileRef) -> ArtifactKind {
    let mime = file.mime.split(separator: ";", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    if rasterTypes.contains(mime) { return .image }
    if textTypes.contains(mime) { return .text }
    if mime == "application/pdf" { return .document }
    if audioTypes.contains(mime) { return .audio }
    if videoTypes.contains(mime) { return .video }
    return .other
  }
}
enum Artifacts {
  /// Earlier files first, then the conversation's, keeping the list in conversation order. A
  /// file a person sent is Shared; one the assistant or a tool produced is Generated.
  static func list(_ conversation: Conversation?, earlier: [EarlierFiles.Entry] = []) -> [Artifact] {
    guard let conversation else { return [] }
    var order: [String] = []
    var byId: [String: Artifact] = [:]
    var messageRoles: [String: String?] = [:]
    func set(_ artifact: Artifact) {
      if byId[artifact.id] == nil { order.append(artifact.id) }
      byId[artifact.id] = artifact
    }
    for message in earlier { for file in message.files ?? [] { set(Artifact(file: file, source: .artifact, messageId: message.id)) } }
    for file in conversation.files where byId[file.id] == nil { set(Artifact(file: file, source: .artifact)) }
    let messages: [(id: String?, role: String?, files: [FileRef]?)] =
      earlier.map { (id: Optional($0.id), role: $0.role, files: $0.files) }
      + conversation.messages.map { (id: Optional($0.id), role: Optional($0.role), files: $0.files) }
    for message in messages {
      for file in message.files ?? [] {
        let previous = byId[file.id]
        let source: Artifact.Source = message.role == "user" || previous?.source == .shared ? .shared
          : message.role == "assistant" || message.role == "tool" ? .generated : previous?.source ?? .artifact
        // What the list already knew about a file wins over a later mention of it.
        var merged = file
        if let known = previous?.file {
          merged = FileRef(id: known.id, name: known.name, mime: known.mime, size: known.size ?? file.size, url: known.url ?? file.url)
        }
        let prevRole = messageRoles[file.id] ?? nil
        let visibleRole = message.role == "user" || message.role == "assistant"
        var messageId = previous?.messageId
        if let id = message.id, !id.isEmpty, messageId == nil || (prevRole == "tool" && visibleRole) {
          messageId = id
          messageRoles[file.id] = message.role
        }
        set(Artifact(file: merged, source: source, messageId: messageId))
      }
    }
    return order.compactMap { byId[$0] }
  }
  /// Chips under one reply; past this many a "+N more" chip opens the whole list.
  static let replyChipLimit = 4
  /// The files each turn generated, keyed by the ID of the turn's last reply, where its chips go,
  /// as the web's `replyArtifacts` in src/shared/artifacts.ts. A file belongs to the turn it first
  /// appears in, and only Generated files count; files a reply row of the turn already shows as its
  /// attachments are left out. A person's message or a scheduled prompt starts a turn; subagent and
  /// agent rows filed as user messages do not.
  static func replyFiles(_ messages: [Message], artifacts: [Artifact], earlier: [EarlierFiles.Entry] = []) -> [String: [Artifact]] {
    let listed = Dictionary(artifacts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    // A file that first appeared before these messages belongs to that earlier turn.
    var seen = Set(earlier.flatMap { ($0.files ?? []).map(\.id) }), result: [String: [Artifact]] = [:], files: [Artifact] = [], reply: String?
    var shown = Set<String>()
    var prompt: MessageOrigin?
    func close() {
      // A reply row shows its own files as attachments, so a chip would repeat them.
      let chips = files.filter { !shown.contains($0.id) }
      if let reply, !chips.isEmpty { result[reply] = chips }
      files = []; shown = []; reply = nil
    }
    for message in messages {
      // Mirror `continueOrigins` in src/shared/message-origin.ts so assistant replies to legacy
      // agent/diagnostic envelopes inherit `visibility: "activity"` instead of anchoring chips.
      let own: MessageOrigin? =
        (message.role == "user" && message.sender != nil)
        ? MessageOrigin(kind: "human", visibility: "conversation")
        : message.presentationOrigin
      if message.role == "user" {
        prompt = own?.kind == "human" ? nil : own
      }
      let effectiveOrigin: MessageOrigin?
      if let own {
        effectiveOrigin = own
      } else if message.role == "assistant", var inherited = prompt {
        inherited.visibility = ["agent", "diagnostic"].contains(inherited.kind) ? "activity" : "conversation"
        effectiveOrigin = inherited
      } else {
        effectiveOrigin = nil
      }
      let isActivity = effectiveOrigin?.visibility == "activity"
      if message.role == "user" && [nil, "human", "scheduled"].contains(effectiveOrigin?.kind) { close() }
      for file in message.files ?? [] where seen.insert(file.id).inserted {
        if let artifact = listed[file.id], artifact.source == .generated { files.append(artifact) }
      }
      if message.role == "assistant" && message.interim != true && !isActivity
        && (!message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(message.files ?? []).isEmpty) {
        reply = message.id
        for file in message.files ?? [] { shown.insert(file.id) }
      }
    }
    close()
    return result
  }
  /// The chips for a loaded window, attributed exactly as the file list shows the same files, matching
  /// the web's `unknownEarlierFiles` rule. A window that starts after the beginning needs the file-bearing
  /// messages before it: until they are known it has no chips.
  static func windowReplyFiles(_ conversation: Conversation?, earlier: [EarlierFiles.Entry]?) -> [String: [Artifact]] {
    guard let conversation else { return [:] }
    if needsEarlier(conversation) && earlier == nil { return [:] }
    let older = earlier ?? []
    return replyFiles(conversation.messages, artifacts: list(conversation, earlier: older), earlier: older)
  }
  /// Whether a window starts after the beginning, so attributing its files needs the history before it.
  static func needsEarlier(_ conversation: Conversation) -> Bool { (conversation.earlier ?? 0) > 0 || (conversation.earlierFiles ?? 0) > 0 }
  /// The web's size label, shared with `UploadRules.formatBytes` (`src/shared/uploads.ts`).
  static func size(_ bytes: Int?) -> String {
    guard let bytes, bytes >= 0 else { return "" }
    return UploadRules.formatBytes(bytes)
  }
  static func filter(_ artifacts: [Artifact], query: String, kind: ArtifactKind) -> [Artifact] {
    let query = query.trimmingCharacters(in: .whitespaces).lowercased()
    return artifacts.filter {
      (query.isEmpty || $0.file.name.lowercased().contains(query)) && (kind == .all || ArtifactKind.of($0.file) == kind)
    }
  }
  /// Maximum text preview size (256 KB, matching the web's `textPreviewLimit`).
  static let textPreviewLimit = 256 * 1024
  private static let extensionLanguage: [String: String] = [
    "ts": "ts", "mts": "ts", "cts": "ts", "tsx": "ts",
    "js": "js", "mjs": "js", "cjs": "js", "jsx": "js",
    "json": "json", "jsonc": "json", "json5": "json",
    "py": "python", "swift": "swift", "rs": "rust", "go": "go",
    "java": "java", "kt": "kotlin", "kts": "kotlin", "rb": "ruby", "php": "php",
    "c": "c", "h": "c", "cpp": "cpp", "cc": "cpp", "cxx": "cpp", "hpp": "cpp",
    "css": "css", "scss": "css", "less": "css",
    "html": "html", "htm": "html", "xml": "xml", "svg": "xml", "plist": "xml",
    "yml": "yaml", "yaml": "yaml", "toml": "ini", "ini": "ini",
    "sh": "bash", "bash": "bash", "zsh": "bash",
    "sql": "sql", "diff": "diff", "patch": "diff",
    "md": "markdown", "markdown": "markdown",
  ]
  /// Determines a `SyntaxHighlighter` language for an artifact from its filename or MIME type.
  static func language(for file: FileRef) -> String? {
    let ext = (file.name as NSString).pathExtension.lowercased()
    if !ext.isEmpty, let lang = extensionLanguage[ext] { return lang }
    let mime = file.mime.split(separator: ";", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    if mime == "application/json" { return "json" }
    if mime == "text/markdown" { return "markdown" }
    return nil
  }
  /// Whether a text artifact should offer a Markdown Preview / Source toggle.
  static func isMarkdown(_ file: FileRef) -> Bool {
    let mime = file.mime.split(separator: ";", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    let ext = (file.name as NSString).pathExtension.lowercased()
    return mime == "text/markdown" || ext == "md" || ext == "markdown"
  }
  /// Resolves the best visible message ID for "Jump to message", mapping tool-only artifacts to their turn's reply.
  static func jumpMessageId(for artifact: Artifact, in conversation: Conversation?, replyFiles: [String: [Artifact]]) -> String? {
    let toolIds = Set((conversation?.messages ?? []).filter { $0.role == "tool" }.map(\.id))
    if let replyId = replyFiles.first(where: { $0.value.contains { $0.id == artifact.id } })?.key,
      artifact.messageId == nil || toolIds.contains(artifact.messageId ?? "")
    {
      return replyId
    }
    return artifact.messageId
  }
}

struct ConversationFilesView: View {
  /// The file a reply's chip opened the list on: scrolled to and marked when the list appears.
  var focus: String? = nil
  /// Optional handler to jump to the message that owns an artifact.
  var onJumpToMessage: ((String) -> Void)? = nil
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var kind = ArtifactKind.all
  @State private var search = ""
  @State private var searchPresented = false
  @State private var preview: PreviewFile?
  @State private var previewTask: Task<Void, Never>?
  @State private var openingFile: FileRef?
  @State private var previewError: String?
  @State private var inspectedText: Artifact?
  var body: some View {
    let artifacts = store.conversationArtifacts
    let filtered = Artifacts.filter(artifacts, query: search, kind: kind)
    NavigationStack {
      ScrollViewReader { proxy in
      List {
        Section {
          Picker("File type", selection: $kind) { ForEach(ArtifactKind.allCases) { Text($0.label).tag($0) } }
          notices(artifacts)
          if let openingFile { ProgressView("Opening \(openingFile.name)…").font(.subheadline).foregroundStyle(Palette.muted) }
        }
        content(artifacts, filtered)
      }.onAppear { if let focus { proxy.scrollTo(focus, anchor: .center) } }
      .householdListBackground().accessibilityIdentifier("artifactsList").searchable(text: $search, isPresented: $searchPresented, prompt: "Find a filename")
        .navigationTitle("Outputs").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        .navigationDestination(item: $inspectedText) { artifact in
          let jumpId = Artifacts.jumpMessageId(for: artifact, in: store.conversation, replyFiles: store.replyFiles)
          ArtifactTextPreviewView(
            artifact: artifact,
            jumpMessageId: jumpId,
            onJumpToMessage: onJumpToMessage.map { jump in { id in dismiss(); jump(id) } },
            onQuickLook: { openPreview(artifact.file) })
        }
        .task { await store.loadEarlierFiles() }
      }
    }.sheet(item: $preview) { FilePreview(file: $0).ignoresSafeArea().coveringChat(store) }
      .alert("Couldn't open file", isPresented: Binding(get: { previewError != nil }, set: { if !$0 { previewError = nil } })) {
        Button("OK", role: .cancel) { previewError = nil }
      } message: { Text(previewError ?? "") }
      .onDisappear { previewTask?.cancel() }
  }
  private func openPreview(_ file: FileRef) {
    previewError = nil; openingFile = file
    previewTask = store.open(file, present: { value in preview = value; openingFile = nil },
      onError: { error in previewError = error.localizedDescription; openingFile = nil })
  }
  private func openManagedArtifact(_ artifact: Artifact) {
    if ArtifactKind.of(artifact.file) == .text {
      inspectedText = artifact
    } else {
      openPreview(artifact.file)
    }
  }
  @ViewBuilder private func notices(_ artifacts: [Artifact]) -> some View {
    if !store.connected {
      Text(artifacts.isEmpty ? "Files are unavailable until your assistant reconnects."
        : "The connection is unavailable. These are the last reported files; opening one may need a reconnect.")
        .font(.footnote).foregroundStyle(Palette.muted)
    }
    if store.loadingEarlierFiles {
      ProgressView("Loading files from earlier in the conversation…")
    } else if store.earlierFilesFailed {
      Text("Files from earlier in the conversation could not be loaded. Close and reopen this list to try again.")
        .font(.footnote).foregroundStyle(Palette.muted).accessibilityIdentifier("earlierFilesFailed")
    }
  }
  @ViewBuilder private func content(_ artifacts: [Artifact], _ filtered: [Artifact]) -> some View {
    if store.conversation == nil && store.connected {
      ProgressView("Loading your conversation’s files…").frame(maxWidth: .infinity)
    } else if artifacts.isEmpty {
      if !store.loadingEarlierFiles {
        ContentUnavailableView { Label("No outputs yet", systemImage: "doc") } description: {
          Text("Generated outputs and files shared in this conversation will appear here.").foregroundStyle(Palette.muted)
        }
      }
    } else if filtered.isEmpty {
      ContentUnavailableView {
        Text("No matching files")
      } description: {
        Text("Try another filename or file type.").foregroundStyle(Palette.muted)
      } actions: {
        Button("Clear filters") { search = ""; kind = .all; searchPresented = false }.buttonStyle(.accentProminent).controlSize(.large)
      }
    } else {
      ForEach(filtered) { artifact in
        let jumpId = Artifacts.jumpMessageId(for: artifact, in: store.conversation, replyFiles: store.replyFiles)
        ArtifactRow(
          artifact: artifact,
          openManaged: { _ in openManagedArtifact(artifact) },
          opening: openingFile?.id == artifact.id,
          focused: focus == artifact.id,
          jumpMessageId: jumpId,
          onJumpToMessage: onJumpToMessage.map { jump in { id in dismiss(); jump(id) } })
          .listRowBackground(focus == artifact.id ? Palette.accent.opacity(0.14) : nil)
      }
    }
  }
}

/// Text/code/Markdown preview inside Artifacts with syntax highlighting, Copy, Preview/Source toggle, and Jump to message.
struct ArtifactTextPreviewView: View {
  var artifact: Artifact
  var jumpMessageId: String? = nil
  var onJumpToMessage: ((String) -> Void)? = nil
  var onQuickLook: () -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.colorScheme) private var scheme
  @State private var text: String?
  @State private var truncated = false
  @State private var error: String?
  @State private var mode: Mode
  @State private var copied = false
  @State private var copyResetTask: Task<Void, Never>?

  enum Mode: String, CaseIterable, Identifiable {
    case preview = "Preview"
    case source = "Source"
    var id: String { rawValue }
  }

  init(artifact: Artifact, jumpMessageId: String? = nil, onJumpToMessage: ((String) -> Void)? = nil, onQuickLook: @escaping () -> Void) {
    self.artifact = artifact
    self.jumpMessageId = jumpMessageId
    self.onJumpToMessage = onJumpToMessage
    self.onQuickLook = onQuickLook
    _mode = State(initialValue: Artifacts.isMarkdown(artifact.file) ? .preview : .source)
  }

  private var isMarkdown: Bool { Artifacts.isMarkdown(artifact.file) }
  private var language: String? { Artifacts.language(for: artifact.file) }

  var body: some View {
    VStack(spacing: 0) {
      if isMarkdown, text != nil {
        Picker("View mode", selection: $mode) {
          ForEach(Mode.allCases) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .accessibilityIdentifier("artifactMarkdownMode")
      }
      Group {
        if let error {
          VStack(spacing: 12) {
            ErrorBanner(message: error)
            Button("Retry preview") { Task { await load() } }.buttonStyle(.bordered)
          }.padding()
        } else if let text {
          ScrollView {
            VStack(alignment: .leading, spacing: 12) {
              if text.isEmpty {
                Text("This file is empty.").foregroundStyle(Palette.muted)
              } else if isMarkdown && mode == .preview {
                MarkdownView(text: text)
              } else {
                highlightedText(text)
                  .font(MarkdownCodeBlock.codeFont)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(14)
                  .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                  .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line))
              }
              if truncated {
                Text("Showing the first 256 KB. Open in Quick Look to read or share the rest.")
                  .font(.footnote)
                  .foregroundStyle(Palette.muted)
              }
            }.padding(16)
          }
        } else {
          ProgressView("Loading preview…").frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .background(Palette.surface(scheme))
    .navigationTitle(artifact.file.name)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItemGroup(placement: .topBarTrailing) {
        if let text {
          Button(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") {
            copy(text)
          }.accessibilityIdentifier("artifactCopyButton")
        }
        if let jumpMessageId, let onJumpToMessage {
          Button("Jump to message", systemImage: "arrow.up.message") {
            onJumpToMessage(jumpMessageId)
          }.accessibilityIdentifier("artifactJumpButton")
        }
        Button("Share or open", systemImage: "square.and.arrow.up", action: onQuickLook)
      }
    }
    .task(id: artifact.id) { await load() }
    .onDisappear { copyResetTask?.cancel() }
  }

  @ViewBuilder private func highlightedText(_ value: String) -> some View {
    if let language, let tokens = SyntaxHighlighter.tokens(value, language: language) {
      Text(SyntaxHighlighter.attributed(tokens, style: CodeTheme.style))
    } else {
      Text(value)
    }
  }

  private func load() async {
    error = nil; text = nil; truncated = false
    guard let api = store.api else { error = "Reconnect to preview this file."; return }
    do {
      let data = try await api.file(artifact.file.managedPath)
      guard !Task.isCancelled else { return }
      let limited = data.count > Artifacts.textPreviewLimit
      let slice = limited ? data.prefix(Artifacts.textPreviewLimit) : data
      truncated = limited
      text = String(decoding: slice, as: UTF8.self)
    } catch is CancellationError {} catch {
      self.error = error.localizedDescription
    }
  }

  private func copy(_ value: String) {
    UIPasteboard.general.string = value
    copied = true
    AccessibilityNotification.Announcement("Contents copied.").post()
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2))
      guard !Task.isCancelled else { return }
      copied = false
    }
  }
}

/// One file: its name, then source, type and size as the web's list and detail show them.
struct ArtifactRow: View {
  var artifact: Artifact
  var openManaged: (FileRef) -> Void
  var opening = false
  /// The file a reply's chip opened the list on.
  var focused = false
  var jumpMessageId: String? = nil
  var onJumpToMessage: ((String) -> Void)? = nil
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(AppStore.self) private var store
  @Environment(\.openURL) private var openURL
  var body: some View {
    let location = artifact.file.location(origin: store.api?.baseURL)
    Button { open(location) } label: {
      HStack(alignment: .top, spacing: 12) {
        if opening { ProgressView().controlSize(.small).frame(width: 24, height: 24).accessibilityHidden(true) }
        else { Image(systemName: icon(location)).font(.system(size: 20)).frame(width: 24, height: 24).foregroundStyle(Palette.muted).accessibilityHidden(true) }
        VStack(alignment: .leading, spacing: 3) {
          Text(artifact.file.name).lineLimit(typeSize.isAccessibilitySize ? nil : 2).foregroundStyle(Color.primary)
          Text(detail).font(.footnote).foregroundStyle(Palette.muted)
          if let note = note(location) { Text(note).font(.footnote).foregroundStyle(Palette.muted) }
        }.frame(maxWidth: .infinity, alignment: .leading)
      }.frame(minHeight: 44).contentShape(Rectangle())
    }.disabled(location == .unsupported).accessibilityIdentifier("artifact-" + artifact.file.id)
      .accessibilityHint(hint(location)).accessibilityValue(opening ? "Opening file" : focused ? "From the reply" : "")
      .accessibilityAddTraits(focused ? .isSelected : [])
      .contextMenu {
        if let jumpMessageId, let onJumpToMessage {
          Button("Jump to message", systemImage: "arrow.up.message") { onJumpToMessage(jumpMessageId) }
        }
      }
      .swipeActions(edge: .trailing, allowsFullSwipe: false) {
        if let jumpMessageId, let onJumpToMessage {
          Button { onJumpToMessage(jumpMessageId) } label: {
            Label("Jump to message", systemImage: "arrow.up.message")
          }.tint(Palette.accent)
        }
      }
  }
  private var detail: String {
    let size = Artifacts.size(artifact.file.size)
    return "\(artifact.source.rawValue) · \(ArtifactKind.of(artifact.file).typeName)" + (size.isEmpty ? "" : " · \(size)")
  }
  private func open(_ location: FileLocation) {
    switch location {
    case .managed: openManaged(artifact.file)
    case .external(let url): openURL(url)
    case .unsupported: break
    }
  }
  private func icon(_ location: FileLocation) -> String {
    if case .external = location { return "arrow.up.right.square" }
    return ArtifactKind.of(artifact.file) == .image ? "photo" : "doc"
  }
  private func note(_ location: FileLocation) -> String? {
    switch location {
    case .managed: nil
    case .external: "This file is hosted outside the app. Open its source to view it."
    case .unsupported: "This file has no supported download address."
    }
  }
  private func hint(_ location: FileLocation) -> String {
    if case .external = location { return "Opens the file's source in your browser." }
    return "Download and preview this file. Share or save it from the preview."
  }
}

/// Opens the artifacts sheet from a reply's file chips: on one file, or on the whole list for "+N more".
private struct OpenReplyFileKey: EnvironmentKey { static let defaultValue: @MainActor (String?) -> Void = { _ in } }
extension EnvironmentValues {
  var openReplyFile: @MainActor (String?) -> Void {
    get { self[OpenReplyFileKey.self] }
    set { self[OpenReplyFileKey.self] = newValue }
  }
}
/// The files a reply's turn produced, as chips under it, as the web's ReplyFiles shows them.
struct ReplyFilesView: View {
  var artifacts: [Artifact]
  @Environment(\.openReplyFile) private var open
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    let shown = Array(artifacts.prefix(Artifacts.replyChipLimit)), more = artifacts.count - shown.count
    WrapLayout(spacing: 6, lineSpacing: 0) {
      ForEach(shown) { artifact in
        let kind = ArtifactKind.of(artifact.file)
        chip { open(artifact.id) } label: {
          Label { Text(artifact.file.name).lineLimit(1).truncationMode(.middle) } icon: {
            Image(systemName: Self.symbol(kind)).foregroundStyle(Palette.accent)
          }
        }.accessibilityLabel("\(artifact.file.name), \(kind.typeName)").accessibilityHint("Opens it in Outputs")
          .accessibilityIdentifier("replyFile-" + artifact.id)
      }
      if more > 0 {
        chip { open(nil) } label: { Text("+\(more) more").foregroundStyle(Palette.muted) }
          .accessibilityLabel("\(more) more \(more == 1 ? "file" : "files")").accessibilityHint("Opens Outputs")
          .accessibilityIdentifier("replyFilesMore")
      }
    }.accessibilityElement(children: .contain).accessibilityLabel("Files from this reply")
  }
  private func chip(_ action: @escaping () -> Void, @ViewBuilder label: () -> some View) -> some View {
    Button(action: action) {
      // Sized to its name; a name too long for the line truncates in the middle.
      label().font(.footnote).padding(.horizontal, 11).frame(minHeight: 36)
        .background(Palette.surface(scheme), in: Capsule()).overlay(Capsule().stroke(Palette.line))
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
  static func symbol(_ kind: ArtifactKind) -> String {
    switch kind {
    case .image: "photo"
    case .text: "doc.text"
    case .audio: "waveform"
    case .video: "film"
    case .all, .document, .other: "doc"
    }
  }
}
