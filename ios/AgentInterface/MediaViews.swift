import CryptoKit
import ImageIO
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
import os

struct AuthenticatedImage: View {
  let path: String
  /// The longest side, in pixels, the image is decoded at. An avatar needs a few hundred; a transcript image the default.
  /// Part of the cache key, so a small decode never stands in for a large one.
  var maxPixelSize: Int = AuthenticatedImage.maxPixelSize
  /// When set, the image lays itself out as a transcript thumbnail up to this height, and holds a steady rounded box
  /// while it loads, so the row around it does not jump when the picture arrives or returns after eviction.
  var thumbnailMaxHeight: CGFloat? = nil
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// The image this view loaded, with the key it was loaded for, so a recycled row never shows another path's picture.
  @State private var loaded: (key: String, image: UIImage)?
  @State private var failedKey: String?
  var body: some View {
    let key = Self.cacheKey(path, scope: store?.scope, maxPixelSize: maxPixelSize)
    // A picture already decoded paints on the first frame, with no spinner between a recycled row and its image.
    let shown = Self.cache.object(forKey: key as NSString) ?? (loaded?.key == key ? loaded?.image : nil)
    let failed = shown == nil && failedKey == key
    Group {
      if let shown {
        if let thumbnailMaxHeight {
          Image(uiImage: shown).resizable().scaledToFit().frame(maxHeight: thumbnailMaxHeight).transition(.opacity)
        } else {
          Image(uiImage: shown).resizable().transition(.opacity)
        }
      } else if let thumbnailMaxHeight {
        ThumbnailPlaceholder(failed: failed, aspectRatio: Self.aspectRatios[key], maxHeight: thumbnailMaxHeight)
      } else if failed {
        Image(systemName: "photo.badge.exclamationmark").resizable().scaledToFit().padding(10)
          .foregroundStyle(Palette.secondaryText)
      } else {
        ProgressView()
      }
    }
    // Only a picture that arrives fades in; one drawn from the cache is there from the start, so nothing changes.
    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: shown != nil)
    .task(id: key) {
      if Self.cache.object(forKey: key as NSString) != nil { return }
      do {
        // All images, including portraits, use the authenticated file API.
        guard let store, store.api != nil, path.hasPrefix("/api/files/") else {
          failedKey = key
          return
        }
        let image = try await Self.load(path, store, maxPixelSize: maxPixelSize)
        guard !Task.isCancelled else { return }
        if let image { loaded = (key, image); failedKey = nil } else { failedKey = key }
      } catch is CancellationError {} catch { failedKey = key }
    }
  }
  /// Downloads an image for the account it starts under. The same member signing in again ends the download with
  /// its client, so it starts over on the new one. Leaving the screen, or another account, ends it for good.
  static func load(_ path: String, _ store: AppStore, maxPixelSize: Int = AuthenticatedImage.maxPixelSize) async throws -> UIImage? {
    let key = cacheKey(path, scope: store.scope, maxPixelSize: maxPixelSize) as NSString
    while let api = store.api {
      do {
        let image = try await loads.image(key, client: ObjectIdentifier(api), maxPixelSize: maxPixelSize) { try await api.file(path) }
        // Decoding runs off the main actor, so the account can change after the download has ended.
        guard cacheKey(path, scope: store.scope, maxPixelSize: maxPixelSize) == key as String else { throw CancellationError() }
        if let image { remember(image, for: key as String) }
        return image
      } catch is CancellationError {
        guard !Task.isCancelled, store.api !== api, cacheKey(path, scope: store.scope, maxPixelSize: maxPixelSize) == key as String
        else { throw CancellationError() }
      }
    }
    throw CancellationError()
  }
  /// The transcript's decode of a picture when it is still in memory, for the viewer to show while it loads a sharper one.
  static func cachedImage(_ path: String, _ store: AppStore) -> UIImage? {
    cache.object(forKey: cacheKey(path, scope: store.scope, maxPixelSize: maxPixelSize) as NSString)
  }
  /// The views waiting for this image on the current client.
  static func waiting(_ path: String, _ store: AppStore, maxPixelSize: Int = AuthenticatedImage.maxPixelSize) -> Int {
    store.api.map { loads.waiting(cacheKey(path, scope: store.scope, maxPixelSize: maxPixelSize) as NSString, client: ObjectIdentifier($0)) } ?? 0
  }
  /// Each loaded picture's shape, so a thumbnail whose image left the memory cache keeps its box while it comes back.
  private(set) static var aspectRatios: [String: CGFloat] = [:]
  private static func remember(_ image: UIImage, for key: String) {
    guard image.size.width > 0, image.size.height > 0 else { return }
    if aspectRatios.count >= 1_000 { aspectRatios.removeAll(keepingCapacity: true) }
    aspectRatios[key] = image.size.width / image.size.height
  }
  /// One download and decode per image at a time: the same picture in a reply and the file
  /// list, or a row scrolled back in, waits for the load already running.
  private static let loads = ImageLoads()
  @MainActor final class ImageLoads {
    private struct Load { var task: Task<UIImage?, Error>; var waiters = 1; var abandoned = 0 }
    /// The cache key's text, since a String crosses into the cancellation handler and an NSString does not, and the
    /// client: each has its own loads, so one a sign-in ended is never joined.
    private struct Key: Hashable, Sendable { var text: String; var client: ObjectIdentifier? }
    private var running: [Key: Load] = [:]
    func waiting(_ cacheKey: NSString, client: ObjectIdentifier?) -> Int { running[Key(text: cacheKey as String, client: client)]?.waiters ?? 0 }
    func image(
      _ cacheKey: NSString, client: ObjectIdentifier? = nil, maxPixelSize: Int = AuthenticatedImage.maxPixelSize,
      fetch: @escaping @MainActor () async throws -> Data
    ) async throws -> UIImage? {
      let key = Key(text: cacheKey as String, client: client)
      // A load every view abandoned is ending; a new view starts its own.
      if let load = running[key], !load.task.isCancelled {
        running[key]?.waiters += 1
        return try await wait(key, load.task)
      }
      let task = Task {
        let disk = AuthenticatedImage.disk, name = key.text
        let diskGeneration = disk.currentGeneration
        // A picture from an earlier launch, or one the memory cache let go, comes back from disk without a download.
        let stored = await Task.detached(priority: .userInitiated) { disk.image(for: name) }.value
        let image: UIImage?
        if let stored {
          image = stored
        } else {
          let data = try await fetch()
          try Task.checkCancellation()
          // Decoding a camera photo takes tens of milliseconds, so it stays off the main actor, as does writing it down.
          image = await Task.detached(priority: .userInitiated) {
            guard !Task.isCancelled else { return nil as UIImage? }
            let image = AuthenticatedImage.downsampled(data, maxPixelSize: maxPixelSize)
            if let image { disk.store(image, for: name, expectedGeneration: diskGeneration) }
            return image
          }.value
        }
        if let image, disk.currentGeneration == diskGeneration, let cgImage = image.cgImage {
          AuthenticatedImage.cache.setObject(image, forKey: key.text as NSString, cost: cgImage.bytesPerRow * cgImage.height)
        }
        return image
      }
      running[key] = Load(task: task)
      return try await wait(key, task)
    }
    private func wait(_ key: Key, _ task: Task<UIImage?, Error>) async throws -> UIImage? {
      defer { leave(key, task) }
      return try await withTaskCancellationHandler { try await task.value } onCancel: {
        Task { @MainActor in self.abandon(key, task) }
      }
    }
    private func leave(_ key: Key, _ task: Task<UIImage?, Error>) {
      guard let load = running[key], load.task == task else { return }
      if load.waiters > 1 { running[key]?.waiters -= 1 } else { running[key] = nil }
    }
    /// Views that scrolled away stop the download, unless another view still waits for it.
    private func abandon(_ key: Key, _ task: Task<UIImage?, Error>) {
      guard running[key]?.task == task else { return }
      running[key]?.abandoned += 1
      if let load = running[key], load.abandoned >= load.waiters { task.cancel() }
    }
  }
  /// Decoded images by server, identity and path, bounded like a browser's memory cache.
  private static let cache: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.totalCostLimit = 64 * 1024 * 1024
    return cache
  }()
  /// Wide enough for a full-width transcript image on any iPhone or iPad. A camera photo decoded
  /// at full size would hold about 46 MB; Quick Look still opens the original.
  nonisolated static let maxPixelSize = 1600
  /// The decode size for an avatar or other picture drawn `points` across: three pixels a point, never under 96.
  nonisolated static func pixelSize(forPoints points: CGFloat) -> Int { max(96, Int((points * 3).rounded(.up))) }
  nonisolated static func downsampled(_ data: Data, maxPixelSize: Int = AuthenticatedImage.maxPixelSize) -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    return UIImage(cgImage: image)
  }
  /// Decoded images by server and identity (the scope), path and decode size.
  nonisolated static func cacheKey(_ path: String, scope: String?, maxPixelSize: Int) -> String {
    "\(scope ?? ""):\(path)@\(maxPixelSize)"
  }
  /// Decoded pictures kept on disk across launches and memory warnings.
  nonisolated static let disk = ImageDiskCache(
    directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("AuthenticatedImages", isDirectory: true))
  /// Drops cached images from memory and disk on sign-out, account switch, or session expiry.
  /// The disk cache's generation advances immediately so any in-flight decode from the previous
  /// session cannot write back after the clear begins.
  static func clearCaches() {
    cache.removeAllObjects()
    aspectRatios.removeAll()
    disk.clearInBackground()
  }
}

/// Decoded pictures on disk, named by a hash of their cache key so neither a path nor a scope shows in a file name.
/// Bounded by size and age: a write trims the oldest files past `byteLimit`, and files older than `maxAge` are dropped.
/// Every method does file work, so callers run it off the main actor.
final class ImageDiskCache: Sendable {
  let directory: URL
  let byteLimit: Int
  let maxAge: TimeInterval
  private struct State: Sendable {
    var generation: UInt64 = 0
    var lastTrim: Date = .distantPast
  }
  private let state = OSAllocatedUnfairLock(initialState: State())
  private let ioLock = NSLock()

  init(directory: URL, byteLimit: Int = 50 * 1024 * 1024, maxAge: TimeInterval = 7 * 24 * 60 * 60) {
    self.directory = directory
    self.byteLimit = byteLimit
    self.maxAge = maxAge
  }

  /// Advances on every clear so an in-flight decode started before sign-out or session expiry cannot write back.
  var currentGeneration: UInt64 { state.withLock(\.generation) }

  func url(for key: String) -> URL {
    let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    return directory.appendingPathComponent(digest, isDirectory: false)
  }
  func image(for key: String, now: Date = Date()) -> UIImage? {
    let file = url(for: key)
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: file.path),
      let modified = attributes[.modificationDate] as? Date
    else { return nil }
    guard now.timeIntervalSince(modified) < maxAge, let data = try? Data(contentsOf: file), let image = UIImage(data: data) else {
      try? FileManager.default.removeItem(at: file)
      return nil
    }
    // Read again, so it counts as recent when the folder is trimmed. Decoded now, since it was stored at its decode size.
    try? FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: file.path)
    return image.preparingForDisplay() ?? image
  }
  func store(_ image: UIImage, for key: String, now: Date = Date(), expectedGeneration: UInt64? = nil) {
    if let expectedGeneration, currentGeneration != expectedGeneration { return }
    guard let cgImage = image.cgImage else { return }
    let opaque = [CGImageAlphaInfo.none, .noneSkipFirst, .noneSkipLast].contains(cgImage.alphaInfo)
    guard let data = opaque ? image.jpegData(compressionQuality: 0.9) : image.pngData() else { return }
    ioLock.withLock {
      if let expectedGeneration, currentGeneration != expectedGeneration { return }
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      guard (try? data.write(to: url(for: key), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil else { return }
      let due = state.withLock { current -> Bool in
        guard now.timeIntervalSince(current.lastTrim) >= 60 else { return false }
        current.lastTrim = now
        return true
      }
      if due { trimLocked(now: now) }
    }
  }
  /// Drops files older than `maxAge`, then the least recently used until the folder fits in `byteLimit`.
  func trim(now: Date = Date()) {
    ioLock.withLock { trimLocked(now: now) }
  }
  private func trimLocked(now: Date) {
    let keys: [URLResourceKey] = [.contentModificationDateKey, .totalFileAllocatedSizeKey, .fileSizeKey]
    guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
    var kept: [(url: URL, modified: Date, size: Int)] = []
    for file in files {
      let values = try? file.resourceValues(forKeys: Set(keys))
      let modified = values?.contentModificationDate ?? .distantPast
      if now.timeIntervalSince(modified) >= maxAge {
        try? FileManager.default.removeItem(at: file)
      } else {
        kept.append((file, modified, values?.totalFileAllocatedSize ?? values?.fileSize ?? 0))
      }
    }
    var total = kept.reduce(0) { $0 + $1.size }
    for file in kept.sorted(by: { $0.modified < $1.modified }) where total > byteLimit {
      try? FileManager.default.removeItem(at: file.url)
      total -= file.size
    }
  }
  func removeAll() {
    state.withLock {
      $0.generation &+= 1
      $0.lastTrim = .distantPast
    }
    ioLock.withLock {
      try? FileManager.default.removeItem(at: directory)
    }
  }
  /// Invalidates in-flight writes immediately on the caller's thread and deletes the folder off the main actor.
  func clearInBackground() {
    state.withLock {
      $0.generation &+= 1
      $0.lastTrim = .distantPast
    }
    let directory = directory, ioLock = ioLock
    Task.detached(priority: .utility) {
      ioLock.withLock {
        try? FileManager.default.removeItem(at: directory)
      }
    }
  }
}

/// The steady box a transcript thumbnail holds while its picture loads or after it failed: the picture's own shape when
/// it was seen before, else a box about the height most pictures take.
struct ThumbnailPlaceholder: View {
  var failed = false
  var aspectRatio: CGFloat?
  var maxHeight: CGFloat = 260
  static let defaultHeight: CGFloat = 180
  var body: some View {
    let box = RoundedRectangle(cornerRadius: 12).fill(Palette.line.opacity(0.25))
      .overlay {
        if failed {
          Image(systemName: "photo.badge.exclamationmark").font(.title2).foregroundStyle(Palette.secondaryText)
        } else {
          ProgressView()
        }
      }
    if let aspectRatio {
      box.aspectRatio(aspectRatio, contentMode: .fit).frame(maxHeight: maxHeight)
    } else {
      box.frame(maxWidth: .infinity).frame(height: min(Self.defaultHeight, maxHeight))
    }
  }
}
private struct OpenManagedFileKey: EnvironmentKey {
  static let defaultValue: (@MainActor (FileRef, String) -> Void)? = nil
}

extension EnvironmentValues {
  /// Optional scene-local file preview handler (used by secondary iPadOS windows so Quick Look
  /// opens in the window the user tapped instead of the main window).
  var openManagedFile: (@MainActor (FileRef, String) -> Void)? {
    get { self[OpenManagedFileKey.self] }
    set { self[OpenManagedFileKey.self] = newValue }
  }
}

/// A file on a message, as the web's FileLink: an app file opens in Quick Look and a file hosted
/// elsewhere opens at its own address.
struct FileAttachmentView: View {
  var file: FileRef
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.openURL) private var openURL
  @Environment(\.zoomNamespace) private var zoomNamespace
  @Environment(\.openManagedFile) private var openManagedFile
  @State private var viewing: ImageViewerItem?
  /// A picture from the app server, which opens in the image viewer and offers Save to Photos on a long press.
  private var picture: ImageViewerItem? {
    guard ImageViewerRules.opensInViewer(mime: file.mime), file.location(origin: store?.api?.baseURL) == .managed else { return nil }
    return ImageViewerItem(path: file.managedPath, name: file.name, label: file.name)
  }
  var body: some View {
    Group {
      if let picture {
        attachment.contextMenu { ImageContextActions(item: picture, open: { presentImageViewer(picture, in: $viewing) }) }
      } else {
        attachment
      }
    }.imageViewer($viewing, store: store)
  }
  @ViewBuilder private var attachment: some View {
    let location = file.location(origin: store?.api?.baseURL)
    let sourceId = "file-\(file.id)"
    let base = Button {
      switch location {
      case .managed:
        if let picture {
          presentImageViewer(picture, in: $viewing)
        } else if let openManagedFile {
          openManagedFile(file, sourceId)
        } else {
          store?.open(file, sourceId: sourceId)
        }
      case .external(let url): openURL(url)
      case .unsupported: break
      }
    } label: {
      VStack(alignment: .leading, spacing: 8) {
        if file.mime.hasPrefix("image/") { thumbnail(location) }
        Label(file.name, systemImage: icon(location)).lineLimit(2)
        if let size = file.size {
          Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)).font(.caption)
            .foregroundStyle(Palette.secondaryText)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    }.buttonStyle(.plain).disabled(location == .unsupported)
      .zoomSource(id: sourceId, in: zoomNamespace)
      .accessibilityHint(picture != nil ? "Opens the picture. Touch and hold to save it to Photos."
        : location == .managed ? "Download and preview this file. Share or save it from the preview."
        : "Opens the file's source in your browser.")
    if location == .managed, let item = DraggableManagedFile.make(file: file, store: store) {
      base.draggable(item) {
        Label(file.name, systemImage: icon(location))
          .font(.footnote.weight(.medium))
          .padding(10)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
      }
    } else {
      base
    }
  }
  @ViewBuilder private func thumbnail(_ location: FileLocation) -> some View {
    switch location {
    case .managed:
      AuthenticatedImage(path: file.managedPath, thumbnailMaxHeight: 260).clipShape(RoundedRectangle(cornerRadius: 12))
    case .external(let url):
      AsyncImage(url: url) { phase in
        if let image = phase.image {
          image.resizable().scaledToFit().frame(maxHeight: 260)
        } else {
          ThumbnailPlaceholder(failed: phase.error != nil)
        }
      }.clipShape(RoundedRectangle(cornerRadius: 12))
    case .unsupported: EmptyView()
    }
  }
  private func icon(_ location: FileLocation) -> String {
    if case .external = location { return "arrow.up.right.square" }
    return file.mime.hasPrefix("image/") ? "photo" : file.mime == "application/pdf" ? "doc.richtext" : "doc.text"
  }
}
struct FilePreview: UIViewControllerRepresentable {
  var file: PreviewFile
  @Environment(\.dismiss) private var dismiss
  func makeCoordinator() -> Coordinator { Coordinator(url: file.url, close: { dismiss() }) }
  func makeUIViewController(context: Context) -> UINavigationController {
    let controller = QLPreviewController()
    controller.dataSource = context.coordinator
    controller.navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done,
      target: context.coordinator, action: #selector(Coordinator.closePreview))
    return UINavigationController(rootViewController: controller)
  }
  func updateUIViewController(_ uiViewController: UINavigationController, context: Context) {}
  static func dismantleUIViewController(
    _ uiViewController: UINavigationController, coordinator: Coordinator
  ) { try? FileManager.default.removeItem(at: coordinator.url.deletingLastPathComponent()) }
  class Coordinator: NSObject, QLPreviewControllerDataSource {
    var url: URL
    let close: () -> Void
    init(url: URL, close: @escaping () -> Void) { self.url = url; self.close = close }
    @objc func closePreview() { close() }
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int)
      -> QLPreviewItem
    { url as NSURL }
  }
}

/// Native block rendering of the web's Markdown (MessageMarkdown.tsx): paragraphs, headings,
/// nested lists, quotes, rules, code, GFM tables, math and Mermaid diagrams. Links are handled by SwiftUI's attributed
/// text, never an embedded web view.
struct MarkdownView: View {
  let text: String
  /// A reply still arriving: parsed from its last settled block and kept out of the shared caches.
  var streaming = false
  /// Preserve single line breaks as hard breaks (used for 1:1 user chat messages).
  var softBreaks = false
  /// When true, hugs the content width instead of expanding to fill the column (used inside `PersonBubble`).
  var hugsContent = false
  var body: some View {
    let parsed = streaming
      ? MarkdownCache.shared.streamingBlocks(text)
      : (blocks: MarkdownCache.shared.blocks(text, softBreaks: softBreaks), settled: Int.max)
    let blocks = MarkdownBlocksView(blocks: parsed.blocks, settled: parsed.settled)
    if hugsContent {
      blocks.markdownLinks()
    } else {
      blocks.frame(maxWidth: .infinity, alignment: .leading).markdownLinks()
    }
  }
}
extension View {
  /// Opens a reply's links: a managed file in the app's preview, web and mail links in the system.
  func markdownLinks() -> some View { modifier(MarkdownLinks()) }
}
/// Where tapping a reply's link goes.
enum ReplyLink: Equatable {
  /// A file the server manages; nil when the address names none.
  case file(String?)
  case call(number: String)
  /// A page of this app, as a path with its query.
  case inApp(String)
  case system
  case none

  static func of(_ url: URL, origin: URL?) -> ReplyLink {
    let scheme = url.scheme?.lowercased() ?? ""
    let relative = url.scheme == nil && url.host == nil
    let home = origin.map { url.host == $0.host && url.scheme == $0.scheme && url.port == $0.port } ?? false
    if url.path.hasPrefix("/api/files/"), origin != nil, url.host == nil || home {
      return .file(Markdown.managedFileId(url))
    }
    if scheme == "tel" {
      let number = String(url.absoluteString.dropFirst(4))
      let shown = number.removingPercentEncoding ?? number
      return shown.isEmpty ? .none : .call(number: shown)
    }
    // As the web writes its own pages: `/?view=today`, `?bot=ranch`.
    if (relative || home) && (url.path == "/" || url.path.isEmpty),
      let query = URLComponents(url: url, resolvingAgainstBaseURL: true)?.percentEncodedQuery, !query.isEmpty
    {
      return .inApp("/?" + query)
    }
    return ["http", "https", "mailto"].contains(scheme) ? .system : .none
  }
}

private struct MarkdownLinks: ViewModifier {
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.openURL) private var openSystem
  /// The number a reply asked to call, shown before anything dials.
  @State private var calling: (url: URL, number: String)?
  func body(content: Content) -> some View {
    content.environment(\.openURL, OpenURLAction(handler: open))
      .alert("Call \(calling?.number ?? "")?", isPresented: Binding(get: { calling != nil }, set: { if !$0 { calling = nil } })) {
        Button("Call") { if let url = calling?.url { openSystem(url) } }
        Button("Cancel", role: .cancel) {}
      }
  }
  private func open(_ url: URL) -> OpenURLAction.Result {
    switch ReplyLink.of(url, origin: store?.api?.baseURL) {
    case .file(let id):
      guard let store, let id else { return .discarded }
      store.open(
        store.conversation?.files.first { $0.id == id }
          ?? FileRef(id: id, name: "Download", mime: "application/octet-stream"))
    case .call(let number): calling = (url, number)
    case .inApp(let path): Task { await NotificationController.shared.handle(.open(path)) }
    case .system: return .systemAction
    case .none: return .discarded
    }
    return .handled
  }
}
/// A run of blocks. Quotes and list items nest it, so it is type-erased where it recurses.
struct MarkdownBlocksView: View {
  var blocks: [MarkdownBlock]
  var listDepth = 0
  var spacing: CGFloat = 12
  /// Blocks from this index on may still change, as at the end of a streamed reply.
  var settled = Int.max
  @Environment(\.markdownSettled) private var inheritedSettled
  var body: some View {
    VStack(alignment: .leading, spacing: spacing) {
      ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
        MarkdownBlockView(block: block, listDepth: listDepth)
          .environment(\.markdownSettled, inheritedSettled && index < settled)
      }
    }
  }
}
private struct MarkdownSettledKey: EnvironmentKey { static let defaultValue = true }
extension EnvironmentValues {
  /// Whether the Markdown below can no longer change, so its converted text is worth caching.
  var markdownSettled: Bool {
    get { self[MarkdownSettledKey.self] }
    set { self[MarkdownSettledKey.self] = newValue }
  }
}
struct MarkdownBlockView: View {
  var block: MarkdownBlock
  var listDepth: Int
  @Environment(\.markdownSettled) private var settled
  @Environment(\.markdownGround) private var ground
  private var onSolid: Bool { ground == .solid }
  var body: some View {
    switch block {
    case .paragraph(let text):
      paragraphView(text)
    case .heading(let level, let text):
      Text(inline(text)).font(Self.headingFont(level)).textSelection(.enabled)
        .padding(.top, 4).accessibilityAddTraits(.isHeader)
    case .code(let language, let text):
      MarkdownCodeBlock(code: text, language: language)
    case .quote(let blocks):
      // On a solid fill the quote keeps the bubble's white text.
      AnyView(MarkdownBlocksView(blocks: blocks, listDepth: listDepth)).foregroundStyle(onSolid ? Color.white : Palette.quote)
        .padding(.leading, 14)
        .overlay(alignment: .leading) { Rectangle().fill(Self.quoteBar(on: ground)).frame(width: 3) }
    case .list(let list):
      MarkdownListView(list: list, depth: listDepth)
    case .rule:
      Rectangle().fill(Palette.line).frame(height: 1).padding(.vertical, 4).accessibilityHidden(true)
    case .table(let table):
      MarkdownTableView(table: table)
    case .mermaid(let source):
      MermaidFigure(source: source)
    case .math(let source):
      MathFigure(source: source)
    }
  }
  @ViewBuilder private func paragraphView(_ text: String) -> some View {
    let pieces = Markdown.paragraphPieces(text)
    if pieces.count == 1, case .text(let only) = pieces[0] {
      Text(inline(only)).textSelection(.enabled).lineSpacing(4)
    } else {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(pieces.enumerated()), id: \.offset) { _, piece in
          switch piece {
          case .text(let chunk):
            if !chunk.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              Text(inline(chunk)).textSelection(.enabled).lineSpacing(4)
            }
          case .managedImage(let image):
            MarkdownInlineImageView(image: image)
          }
        }
      }
    }
  }
  private func inline(_ text: String) -> AttributedString {
    let value = MarkdownCache.shared.attributed(text, keep: settled)
    return onSolid ? Self.solidInk(value) : value
  }
  /// Text on a solid fill, where a link is white like the words around it, so an underline marks it, as on the web.
  static func solidInk(_ text: AttributedString) -> AttributedString {
    var value = text
    for run in text.runs where run.link != nil { value[run.range].underlineStyle = .single }
    return value
  }
  /// A quote's bar. In the person's bubble it is the mark that says these words are quoted, so it reaches 3:1 there:
  /// `Palette.line` reached 1.16:1 on the tint in light and 1.25:1 in dark, and half white 2.74:1 on the group's green.
  static func quoteBar(on ground: MarkdownGround) -> Color {
    switch ground {
    case .page: Palette.line
    case .tint: Palette.bubbleSecondary
    case .solid: .white.opacity(0.75)
    }
  }
  /// The web's sizes: h1 1.4em, h2 1.2em, and h3 to h6 1.05em, all semibold.
  static func headingFont(_ level: Int) -> Font {
    switch level {
    case 1: .title2.weight(.semibold)
    case 2: .title3.weight(.semibold)
    default: .headline
    }
  }
}
struct MarkdownListView: View {
  var list: MarkdownList
  var depth: Int
  @Environment(\.markdownGround) private var ground
  private var onSolid: Bool { ground == .solid }
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(Array(list.items.enumerated()), id: \.offset) { index, item in
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          marker(index, item)
          // No full-width frame, so a list in a reply bubble lets the bubble hug its text.
          AnyView(MarkdownBlocksView(blocks: item.blocks, listDepth: depth + 1, spacing: 6))
        }.accessibilityElement(children: .combine)
          .accessibilityValue(item.task.map { $0 ? "Completed" : "Incomplete" } ?? "")
      }
    }.padding(.leading, depth == 0 ? 2 : 0)
  }
  @ViewBuilder private func marker(_ index: Int, _ item: MarkdownListItem) -> some View {
    if let done = item.task {
      Image(systemName: done ? "checkmark.square.fill" : "square")
        .foregroundStyle(Self.boxColor(done: done, onSolid: onSolid)).accessibilityHidden(true)
    } else {
      Text(Self.marker(list, index: index, depth: depth)).monospacedDigit().accessibilityHidden(true)
    }
  }
  /// A task's box. On a solid fill both states are white: the system's secondary gray vanishes into the green in light.
  static func boxColor(done: Bool, onSolid: Bool) -> Color { onSolid ? .white : done ? Palette.accent : Palette.secondaryText }
  /// Ordered items count up from the list's first number; bullets change with nesting.
  static func marker(_ list: MarkdownList, index: Int, depth: Int) -> String {
    if let start = list.start { return "\(start + index)." }
    return ["•", "◦", "▪"][min(depth, 2)]
  }
}
struct MarkdownTableView: View {
  var table: MarkdownTable
  @Environment(\.markdownSettled) private var settled
  @Environment(\.colorScheme) private var scheme
  @Environment(\.displayScale) private var displayScale
  @Environment(\.layoutDirection) private var layoutDirection
  var body: some View {
    ScrollView(.horizontal) {
      MarkdownTableGrid(table: table, settled: settled, selectable: true).padding(8)
    }.accessibilityLabel("Table")
      .contextMenu {
        Button("Copy as Markdown", systemImage: "doc.on.doc") { copy(table.markdown, "Table copied as Markdown.") }
        Button("Copy as CSV", systemImage: "tablecells") { copy(table.csv, "Table copied as CSV.") }
        Button("Copy as HTML", systemImage: "chevron.left.forwardslash.chevron.right", action: copyHTML)
        Button("Copy as image", systemImage: "photo", action: copyImage)
      }
      .accessibilityAction(named: "Copy as Markdown") { copy(table.markdown, "Table copied as Markdown.") }
      .accessibilityAction(named: "Copy as CSV") { copy(table.csv, "Table copied as CSV.") }
      .accessibilityAction(named: "Copy as HTML", copyHTML)
      .accessibilityAction(named: "Copy as image", copyImage)
  }
  private func copy(_ text: String, _ announcement: String) {
    UIPasteboard.general.string = text
    AccessibilityNotification.Announcement(announcement).post()
  }
  private func copyHTML() {
    let markup = TableExport.html(table, rightToLeft: layoutDirection == .rightToLeft)
    UIPasteboard.general.setItems([TableExport.htmlItem(markup)])
    AccessibilityNotification.Announcement("Table copied as HTML.").post()
  }
  private func copyImage() {
    guard let png = TableExport.png(table, scheme: scheme, displayScale: displayScale, layoutDirection: layoutDirection) else {
      AccessibilityNotification.Announcement("The table could not be copied as an image.").post()
      return
    }
    UIPasteboard.general.setItems([[UTType.png.identifier: png]])
    AccessibilityNotification.Announcement("Table copied as an image.").post()
  }
  static func alignment(_ value: MarkdownTable.Alignment) -> HorizontalAlignment {
    switch value {
    case .leading: .leading
    case .center: .center
    case .trailing: .trailing
    }
  }
}
/// A table's cells in a grid, for the reply and for its copied image.
private struct MarkdownTableGrid: View {
  var table: MarkdownTable
  var settled: Bool
  var selectable: Bool
  var body: some View {
    Grid(alignment: .leading, horizontalSpacing: 20, verticalSpacing: 10) {
      GridRow {
        ForEach(Array(table.header.enumerated()), id: \.offset) { column, cell in
          cellText(cell).font(.headline)
            .gridColumnAlignment(MarkdownTableView.alignment(table.alignments.indices.contains(column) ? table.alignments[column] : .leading))
        }
      }
      ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
        GridRow {
          ForEach(Array(row.enumerated()), id: \.offset) { _, cell in cellText(cell) }
        }
      }
    }
  }
  @ViewBuilder private func cellText(_ cell: String) -> some View {
    let text = Text(MarkdownCache.shared.attributed(cell, keep: settled))
    if selectable { text.textSelection(.enabled) } else { text }
  }
}
/// A table copied for another app, beside its Markdown and CSV copies: HTML that pastes as a real table into mail,
/// notes and documents, and a picture of the table as the transcript draws it, as the web's Copy as HTML and PNG.
enum TableExport {
  /// The table as HTML, each cell's inline Markdown turned into its tags. A right-to-left reader's table says so,
  /// so it pastes with its columns in the same order.
  static func html(_ table: MarkdownTable, rightToLeft: Bool = false) -> String {
    func cell(_ tag: String, _ text: String, _ alignment: MarkdownTable.Alignment?) -> String {
      let style = switch alignment {
      case .center?: #" style="text-align: center""#
      case .trailing?: #" style="text-align: right""#
      case .leading?, nil: ""
      }
      return "<\(tag)\(style)>\(inlineHTML(text))</\(tag)>"
    }
    func alignment(_ column: Int) -> MarkdownTable.Alignment? {
      table.alignments.indices.contains(column) ? table.alignments[column] : nil
    }
    let head = "<thead><tr>" + table.header.enumerated().map { cell("th", $1, alignment($0)) }.joined() + "</tr></thead>"
    let body = table.rows.isEmpty ? "" : "<tbody>" + table.rows.map { row in
      "<tr>" + row.enumerated().map { cell("td", $1, alignment($0)) }.joined() + "</tr>"
    }.joined() + "</tbody>"
    return "<table\(rightToLeft ? #" dir="rtl""# : "")>" + head + body + "</table>"
  }
  /// One pasteboard item holding the markup twice: as HTML for rich editors, and as its plain text for a code
  /// editor or terminal, which takes the markup itself, as the web writes it.
  static func htmlItem(_ markup: String) -> [String: Any] {
    [UTType.html.identifier: #"<meta charset="utf-8">"# + markup, UTType.utf8PlainText.identifier: markup]
  }
  /// A cell's inline Markdown as HTML: emphasis, code, strikethrough and links become tags, and line breaks `<br>`.
  static func inlineHTML(_ markdown: String) -> String {
    let value = Markdown.attributed(markdown)
    var result = ""
    for run in value.runs {
      var text = escape(String(value[run.range].characters)).replacingOccurrences(of: "\n", with: "<br>")
      let intent = run.inlinePresentationIntent ?? []
      if intent.contains(.code) { text = "<code>\(text)</code>" }
      if intent.contains(.strikethrough) { text = "<del>\(text)</del>" }
      if intent.contains(.emphasized) { text = "<em>\(text)</em>" }
      if intent.contains(.stronglyEmphasized) { text = "<strong>\(text)</strong>" }
      if let link = run.link, ["http", "https", "mailto"].contains(link.scheme?.lowercased() ?? "") {
        text = "<a href=\"\(escape(link.absoluteString))\">\(text)</a>"
      }
      result += text
    }
    return result
  }
  static func escape(_ text: String) -> String {
    text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
      .replacingOccurrences(of: "'", with: "&#39;")
  }
  /// The longest side a copied picture may take, in pixels. A table far wider than the screen draws at a lower
  /// density instead of making a picture other apps refuse.
  static let maxPixels: CGFloat = 8_192
  /// The screen's density, lowered only as far as keeps the picture within `maxPixels`.
  static func pngScale(size: CGSize, displayScale: CGFloat, maxPixels: CGFloat = TableExport.maxPixels) -> CGFloat {
    let longest = max(size.width, size.height)
    guard longest > 0 else { return max(displayScale, 1) }
    return max(min(max(displayScale, 1), maxPixels / longest), 0.1)
  }
  /// The table drawn as the transcript draws it, in the reader's appearance, with a margin of 16 points, as PNG data.
  @MainActor static func png(_ table: MarkdownTable, scheme: ColorScheme, displayScale: CGFloat,
    layoutDirection: LayoutDirection = .leftToRight) -> Data? {
    let renderer = ImageRenderer(content: TableSnapshot(table: table, scheme: scheme)
      .environment(\.colorScheme, scheme).environment(\.layoutDirection, layoutDirection))
    var size = CGSize.zero
    renderer.render { measured, _ in size = measured }
    renderer.scale = pngScale(size: size, displayScale: displayScale)
    renderer.isOpaque = true
    return renderer.uiImage?.pngData()
  }
}
/// A table laid out flat for a picture: every column at its full width, with no scrolling, on the page's color.
struct TableSnapshot: View {
  var table: MarkdownTable
  var scheme: ColorScheme
  var body: some View {
    Grid(alignment: .leading, horizontalSpacing: 20, verticalSpacing: 10) {
      GridRow {
        ForEach(Array(table.header.enumerated()), id: \.offset) { column, cell in
          Text(MarkdownCache.shared.attributed(cell)).font(.headline)
            .gridColumnAlignment(MarkdownTableView.alignment(table.alignments.indices.contains(column) ? table.alignments[column] : .leading))
        }
      }
      Rectangle().fill(Palette.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
      ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
        GridRow {
          ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
            Text(MarkdownCache.shared.attributed(cell)).fixedSize(horizontal: false, vertical: true)
          }
        }
      }
    }
    .foregroundStyle(Color.primary)
    .padding(16)
    .background(Palette.surface(scheme))
  }
}

/// Inline thumbnail for a first-party `/api/files/...` Markdown image, opening in the image viewer on tap.
struct MarkdownInlineImageView: View {
  var image: Markdown.ManagedImage
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.zoomNamespace) private var zoomNamespace
  @Environment(\.openManagedFile) private var openManagedFile
  @State private var viewing: ImageViewerItem?
  private var file: FileRef? {
    guard let fileId = image.fileId else { return nil }
    return store?.conversation?.files.first { $0.id == fileId }
      ?? FileRef(id: fileId, name: image.alt.isEmpty ? "Image" : image.alt, mime: "image/png", url: image.path)
  }
  /// The picture for the viewer, unless its file is a kind the viewer cannot draw, which opens in Quick Look.
  private var picture: ImageViewerItem? {
    guard let file, ImageViewerRules.opensInViewer(mime: file.mime) else { return nil }
    return ImageViewerItem(path: file.managedPath, name: file.name, label: image.alt.isEmpty ? file.name : image.alt)
  }
  var body: some View {
    if let picture {
      thumbnail.contextMenu { ImageContextActions(item: picture, open: { presentImageViewer(picture, in: $viewing) }) }
        .imageViewer($viewing, store: store)
    } else {
      thumbnail
    }
  }
  private var thumbnail: some View {
    let fileId = image.fileId
    let sourceId = fileId.map { "md-file-\($0)" } ?? "md-file"
    return Button {
      guard let file else { return }
      if let picture {
        presentImageViewer(picture, in: $viewing)
      } else if let openManagedFile {
        openManagedFile(file, sourceId)
      } else {
        store?.open(file, sourceId: sourceId)
      }
    } label: {
      AuthenticatedImage(path: image.path, thumbnailMaxHeight: 260)
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line))
    }
    .buttonStyle(.plain)
    .disabled(fileId == nil)
    .zoomSource(id: sourceId, in: zoomNamespace)
    .accessibilityLabel(image.alt.isEmpty ? "View image" : "View image: \(image.alt)")
    .accessibilityHint("Opens the picture. Touch and hold to save it to Photos.")
  }
}

/// A code block with the web's header: the language or "Code", wrap toggle, copy feedback, and
/// collapse/expand for long finished blocks.
struct MarkdownCodeBlock: View {
  // Apply the design to the Font value so the app's rounded design cannot replace it.
  static let codeFont: Font = .footnote.monospaced()
  static let collapseLineThreshold = 24
  static let collapsedPreviewLines = 18

  static func lineCount(_ code: String) -> Int {
    guard !code.isEmpty else { return 0 }
    let trimmed = code.hasSuffix("\n") ? String(code.dropLast()) : code
    return trimmed.split(separator: "\n", omittingEmptySubsequences: false).count
  }

  static func isCollapsible(_ code: String, settled: Bool) -> Bool {
    settled && lineCount(code) > collapseLineThreshold
  }

  static func previewText(_ code: String, maxLines: Int = collapsedPreviewLines) -> String {
    let lines = code.split(separator: "\n", omittingEmptySubsequences: false)
    guard lines.count > maxLines else { return code }
    return lines.prefix(maxLines).joined(separator: "\n")
  }

  var code: String
  var language: String?
  @Environment(\.colorScheme) private var scheme
  @Environment(\.markdownSettled) private var settled
  @State private var copied = false
  @State private var copyResetTask: Task<Void, Never>?
  @State private var wrapped = false
  @State private var expanded = false

  private var lines: Int { Self.lineCount(code) }
  private var collapsible: Bool { Self.isCollapsible(code, settled: settled) }
  private var collapsed: Bool { collapsible && !expanded }

  var body: some View {
    let displayCode = collapsed ? Self.previewText(code) : code
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 10) {
        Text(language ?? "Code").font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
        Spacer()
        Button {
          wrapped.toggle()
        } label: {
          Label(wrapped ? "Unwrap" : "Wrap", systemImage: wrapped ? "arrow.left.and.right" : "arrow.turn.down.left")
            .font(.caption).frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityIdentifier("codeWrapToggle")
        Button(action: copy) {
          Label(copied ? "Copied" : "Copy code", systemImage: copied ? "checkmark" : "doc.on.doc")
            .font(.caption).frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityIdentifier("codeCopyButton")
      }.padding(.horizontal, 12)
      Rectangle().fill(Palette.line).frame(height: 1)
      ZStack(alignment: .bottom) {
        if wrapped {
          codeText(displayCode)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(14)
        } else {
          ScrollView(.horizontal) {
            codeText(displayCode).padding(14)
          }
        }
        if collapsed {
          LinearGradient(colors: [.clear, Palette.raised(scheme)], startPoint: .top, endPoint: .bottom)
            .frame(height: 44)
            .allowsHitTesting(false)
        }
      }.accessibilityLabel(language.map { "\($0) code block" } ?? "Code block")
      if collapsible {
        Rectangle().fill(Palette.line).frame(height: 1)
        Button {
          expanded.toggle()
        } label: {
          Text(expanded ? "Collapse" : "Expand (\(lines) lines)")
            .font(.caption.weight(.medium))
            .foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier("codeCollapseToggle")
      }
    }.background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line))
      // The header's Copied and VoiceOver's announcement confirm a copy; a line under the block would shift the reply.
      .sensoryFeedback(.selection, trigger: copied) { _, now in now }
      .onDisappear { copyResetTask?.cancel() }
      .draggable(code) {
        Text(String(code.prefix(120)))
          .font(Self.codeFont)
          .lineLimit(3)
          .padding(10)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
      }
  }

  @ViewBuilder private func codeText(_ value: String) -> some View {
    // Colored once the block can no longer change; a block still streaming stays plain.
    Group {
      if let colored = MarkdownCache.shared.highlighted(value, language: language, settled: settled, style: CodeTheme.style) {
        Text(colored)
      } else { Text(value) }
    }.font(Self.codeFont).textSelection(.enabled)
  }

  private func copy() {
    UIPasteboard.general.string = code
    copied = true
    AccessibilityNotification.Announcement("Code copied.").post()
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(2))
      guard !Task.isCancelled else { return }
      copied = false
    }
  }
}

/// Code colors in the app's palette: each holds at least 4.5:1 on the raised code background in
/// light and dark, and resolves with the appearance, so one cached string serves both.
enum CodeTheme {
  static let keyword = Color.adaptive(light: "#8A3FA0", dark: "#D7A6E8")
  static let string = Color.adaptive(light: "#86561A", dark: "#E6C07B")
  static let number = Color.adaptive(light: "#1F6A9E", dark: "#8CC4F0")
  static let type = Color.adaptive(light: "#246F59", dark: "#8BD2B2")
  static let attribute = Color.adaptive(light: "#9B4D2A", dark: "#F0A984")
  static func style(_ kind: SyntaxToken.Kind) -> AttributeContainer {
    var container = AttributeContainer()
    switch kind {
    case .keyword: container.foregroundColor = keyword
    case .string: container.foregroundColor = string
    case .number, .meta: container.foregroundColor = number
    case .type: container.foregroundColor = type
    case .attribute: container.foregroundColor = attribute
    case .comment:
      container.foregroundColor = Palette.muted
      container.inlinePresentationIntent = .emphasized
    case .added: container.foregroundColor = Palette.accent
    case .removed: container.foregroundColor = Palette.danger
    }
    return container
  }
}
