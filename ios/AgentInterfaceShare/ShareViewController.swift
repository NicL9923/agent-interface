import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
  private let status = UILabel()
  private let names = UILabel()
  private let picker = UIButton(configuration: .tinted())
  private let summarize = UIButton(configuration: .plain())
  private let save = UIBarButtonItem(title: "Save", style: .done, target: nil, action: nil)
  private var selectedBotId: String?
  private var context: ShareContext?
  private var text = ""
  private var originalText: String?
  private var files: [String] = []
  private let captureId = UUID().uuidString.lowercased()
  private var loading = true
  private var choices: UserDefaults? { UserDefaults(suiteName: ShareInbox.group) }
  private func lastBotKey(_ scope: String) -> String { "share.lastBot.\(scope)" }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    // Cancel and Save stay in the bar, where large text cannot push them off the screen.
    let bar = UINavigationBar()
    let item = UINavigationItem(title: "Share")
    item.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancelShare))
    save.target = self
    save.action = #selector(saveDraft)
    save.isEnabled = false
    item.rightBarButtonItem = save
    bar.items = [item]
    for label in [status, names] {
      label.numberOfLines = 0
      label.font = .preferredFont(forTextStyle: .body)
      label.adjustsFontForContentSizeCategory = true
    }
    names.textColor = .secondaryLabel
    status.text = "Preparing a draft…"
    picker.configuration?.title = "Choose an assistant"
    summarize.configuration?.title = "Summarize snippet on device"
    for button in [picker, summarize] {
      button.configuration?.titleLineBreakMode = .byWordWrapping
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    }
    summarize.isHidden = true
    summarize.addTarget(self, action: #selector(toggleSummarize), for: .touchUpInside)
    let stack = UIStackView(arrangedSubviews: [picker, status, names, summarize])
    stack.axis = .vertical
    stack.spacing = 20
    let scroll = UIScrollView()
    for child in [bar, scroll, stack] { child.translatesAutoresizingMaskIntoConstraints = false }
    view.addSubview(bar)
    view.addSubview(scroll)
    scroll.addSubview(stack)
    let safe = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: safe.topAnchor),
      bar.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
      scroll.topAnchor.constraint(equalTo: bar.bottomAnchor),
      scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
      scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
      scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
      stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
      stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -20),
      stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -20),
    ])
    context = ShareInbox.context()
    picker.showsMenuAsPrimaryAction = true
    picker.menu = UIMenu(children: (context?.bots ?? []).map { bot in UIAction(title: bot.name) { [weak self] _ in self?.choose(bot) } })
    if let context, let bot = context.preselected(lastUsed: choices?.string(forKey: lastBotKey(context.scope))) { choose(bot) }
    Task { await prepare() }
  }
  private func choose(_ bot: ShareContext.Assistant) {
    selectedBotId = bot.id
    picker.configuration?.title = "To \(bot.name)"
  }
  /// Shows a change in status and reads it out to VoiceOver.
  private func say(_ message: String) {
    status.text = message
    UIAccessibility.post(notification: .announcement, argument: message)
  }
  private var nextStep: String { "Save, then open WildBots. Nothing is sent until you send it." }
  private func prepare() async {
    do {
      guard context != nil, let root = ShareInbox.root else { throw CocoaError(.fileNoSuchFile) }
      let directory = root.appendingPathComponent(captureId,isDirectory:true)
      try FileManager.default.createDirectory(at:directory,withIntermediateDirectories:true)
      let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
      guard !providers.isEmpty, providers.count <= 10 else { throw CocoaError(.fileReadTooLarge) }
      for provider in providers {
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
          case .url(let url) = try await load(provider,UTType.url.identifier), !url.isFileURL {
          text += (text.isEmpty ? "" : "\n") + url.absoluteString; continue
        }
        let fileType = [UTType.pdf, UTType.image, UTType.plainText].first { provider.hasItemConformingToTypeIdentifier($0.identifier) }
        guard let fileType else { throw CocoaError(.fileReadUnsupportedScheme) }
        let loaded = try await load(provider, fileType.identifier)
        if case .text(let string) = loaded {
          text += (text.isEmpty ? "" : "\n") + string
          continue
        }
        let name = try await Self.stageAttachment(
          loaded,
          fileType: fileType,
          isImage: fileType.conforms(to: .image),
          suggestedName: provider.suggestedName,
          taken: files,
          directory: directory
        )
        files.append(name)
      }
      guard Utf16Limit.fits(text, 50_000) else { throw CocoaError(.fileReadTooLarge) }
      loading = false
      save.isEnabled = true
      summarize.isHidden = !(OnDeviceIntelligence.isAvailable && text.count >= 240)
      let ready = files.isEmpty ? "Ready to save." : "\(files.count) \(files.count == 1 ? "attachment" : "attachments") ready."
      names.text = files.joined(separator: "\n")
      say("\(ready) \(nextStep)")
    } catch {
      if let root = ShareInbox.root { try? FileManager.default.removeItem(at: root.appendingPathComponent(captureId, isDirectory: true)) }
      save.isEnabled = false
      say(context == nil ? "Open WildBots and sign in before sharing." : "Could not prepare this share. Use a webpage, photo, PDF, or text, up to 10 items and 20 MB per file.") }
  }
  /// A shared item as plain values, read where the provider delivers it: the item itself cannot cross to the main actor.
  private enum Loaded: Sendable { case url(URL), text(String), image(Data), data(Data) }
  /// Reads, prepares, and atomically writes a shared attachment off the main actor, keeping security-scoped access tightly around the read.
  private nonisolated static func stageAttachment(
    _ loaded: Loaded,
    fileType: UTType,
    isImage: Bool,
    suggestedName: String?,
    taken: [String],
    directory: URL
  ) async throws -> String {
    try await Task.detached(priority: .userInitiated) {
      let maxBytes = ShareImage.maxUploadBytes
      var data: Data
      var ext: String
      var suggested = suggestedName
      switch loaded {
      case .text:
        throw CocoaError(.fileReadUnknown)
      case .url(let url):
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard (try url.resourceValues(forKeys: [.fileSizeKey])).fileSize ?? 0 <= maxBytes else {
          throw CocoaError(.fileReadTooLarge)
        }
        data = try Data(contentsOf: url)
        suggested = url.lastPathComponent
        ext = url.pathExtension.isEmpty ? fileType.preferredFilenameExtension ?? "bin" : url.pathExtension
      case .image(let encoded):
        data = encoded
        ext = fileType.preferredFilenameExtension ?? "bin"
      case .data(let bytes):
        data = bytes
        // A .csv handed over as bytes stays a .csv.
        let own = (suggestedName as NSString?)?.pathExtension ?? ""
        ext = !own.isEmpty && UTType(filenameExtension: own)?.conforms(to: fileType) == true
          ? own : fileType.preferredFilenameExtension ?? "bin"
      }
      guard data.count <= maxBytes else { throw CocoaError(.fileReadTooLarge) }
      if isImage {
        let prepared = try ShareImage.prepare(data)
        data = prepared.data
        ext = prepared.ext
      }
      let name = ShareInbox.fileName(suggested, ext: ext, index: taken.count + 1, taken: taken)
      try data.write(to: directory.appendingPathComponent(name), options: .atomic)
      return name
    }.value
  }
  private func load(_ provider: NSItemProvider, _ type: String) async throws -> Loaded {
    let types = provider.registeredTypeIdentifiers
    return try await withCheckedThrowingContinuation { continuation in provider.loadItem(forTypeIdentifier:type, options:nil) { item,error in
      if let error { continuation.resume(throwing:error); return }
      switch item {
      case let url as URL: continuation.resume(returning:.url(url))
      case let string as String: continuation.resume(returning:.text(string))
      case let image as UIImage:
        if let encoded = ShareImage.encode(image, registeredTypes: types) { continuation.resume(returning:.image(encoded)) } else { continuation.resume(throwing:CocoaError(.fileReadUnknown)) }
      case let bytes as Data: continuation.resume(returning:.data(bytes))
      default: continuation.resume(throwing:CocoaError(.fileReadUnknown))
      }
    } }
  }
  @objc private func toggleSummarize() {
    guard !loading else { return }
    if let original = originalText {
      text = original
      originalText = nil
      summarize.configuration?.title = "Summarize snippet on device"
      say("Restored original text. \(nextStep)")
      return
    }
    let source = text
    summarize.isEnabled = false
    say("Summarizing on device…")
    Task { @MainActor [weak self] in
      let summary = await OnDeviceIntelligence.summarizeSharedSnippet(source)
      guard let self else { return }
      self.summarize.isEnabled = true
      if let summary {
        self.originalText = source
        self.text = summary
        self.summarize.configuration?.title = "Restore original text"
        self.say("Summary ready. \(self.nextStep)")
      } else {
        self.say("Kept original text. \(self.nextStep)")
      }
    }
  }
  @objc private func saveDraft() {
    guard !loading, let context, ShareInbox.context()?.scope == context.scope, let root = ShareInbox.root else {
      say("Open WildBots and sign in again before saving this share.")
      save.isEnabled = false
      return
    }
    var capture = SharedCapture(id:captureId,scope:context.scope,botId:selectedBotId,text:text,files:files,createdAt:Date())
    capture.addsToDraft = selectedBotId != nil ? true : nil
    do {
      try JSONEncoder().encode(capture).write(to:root.appendingPathComponent(captureId + ".json"),options:.atomic)
      if let selectedBotId { choices?.set(selectedBotId, forKey: lastBotKey(context.scope)) }
      extensionContext?.completeRequest(returningItems:nil)
    }
    catch { say("Could not save this draft. Try again.") }
  }
  @objc private func cancelShare() {
    if let root = ShareInbox.root { try? FileManager.default.removeItem(at:root.appendingPathComponent(captureId)) }
    extensionContext?.cancelRequest(withError:CocoaError(.userCancelled))
  }
}
