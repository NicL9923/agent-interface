import CryptoKit
import SwiftUI
import UniformTypeIdentifiers

/// Files on their way into a draft: staged on this device, uploaded one at a time in the order
/// they were added, then handed to the store, which owns the draft they join.
@MainActor @Observable
final class AttachmentUploads {
  @ObservationIgnored weak var store: AppStore?
  var items: [AttachmentUpload] = []
  /// Files from the last attempt to attach that could not be added, each with its reason.
  var notice: [String] = []
  /// An upload is in flight, from this queue or an Apple snapshot.
  var activeBotId: String?
  var uploading: Bool { activeBotId != nil }
  func blocksSend(to botId: String?) -> Bool {
    guard let botId else { return false }
    return activeBotId == botId || items.contains { $0.botId == botId }
  }

  /// Persist only the transfer identity and file metadata. An interrupted transfer always
  /// requires Retry, including one which may have completed on the server.
  private struct Entry: Codable {
    var id: UUID
    var botId: String
    var name: String
    var mime: String
    var size: Int
  }
  @ObservationIgnored private var directory: URL?
  private static func location(_ scope: String) -> URL {
    let key = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("PendingUploads", isDirectory: true).appendingPathComponent(key, isDirectory: true)
  }
  static func clear(scope: String) { try? FileManager.default.removeItem(at: location(scope)) }

  func open(scope: String?) {
    let next = scope.map { Self.location($0) }
    guard next != directory else { return }
    reset()
    directory = next
    guard let next, let data = try? Data(contentsOf: next.appendingPathComponent("queue.json")),
      let entries = try? JSONDecoder().decode([Entry].self, from: data) else { return }
    var dropped = false
    for entry in entries {
      let url = next.appendingPathComponent(entry.id.uuidString).appendingPathComponent("upload")
      guard let resource = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
        resource.isRegularFile == true, resource.fileSize == entry.size else {
        notice.append("\(entry.name) is no longer available on this device. Attach it again.")
        dropped = true
        continue
      }
      items.append(AttachmentUpload(id: entry.id, botId: entry.botId, url: url, name: entry.name,
        mime: entry.mime, size: entry.size, status: .failed, error: "Interrupted upload. Retry when ready."))
    }
    if dropped { saveQueue() }
  }

  private func preserve(_ upload: inout AttachmentUpload) throws {
    guard var directory else { return }
    let manager = FileManager.default
    let folder = directory.appendingPathComponent(upload.id.uuidString, isDirectory: true)
    try manager.createDirectory(at: folder, withIntermediateDirectories: true)
    do {
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try directory.setResourceValues(values)
      let source = upload.url.deletingLastPathComponent()
      let destination = folder.appendingPathComponent("upload")
      try manager.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: upload.url.path)
      try manager.moveItem(at: upload.url, to: destination)
      upload.url = destination
      try? manager.removeItem(at: source)
    } catch {
      try? manager.removeItem(at: folder)
      throw error
    }
  }

  private func saveQueue() {
    guard let directory else { return }
    let entries = items.filter { $0.url.deletingLastPathComponent().lastPathComponent == $0.id.uuidString }.map {
      Entry(id: $0.id, botId: $0.botId, name: $0.name, mime: $0.mime, size: $0.size)
    }
    if entries.isEmpty {
      try? FileManager.default.removeItem(at: directory)
      return
    }
    do {
      try JSONEncoder().encode(entries).write(to: directory.appendingPathComponent("queue.json"),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      notice.append("These uploads may not survive closing the app. Keep it open until they finish.")
    }
  }
  @ObservationIgnored private var tasks: [UUID: Task<Void, Never>] = [:]

  /// A file copied into its own private folder, ready to upload.
  struct Staged: Sendable {
    var url: URL
    var name: String
    var mime: String
    var size: Int
  }
  /// What staging found: the files to upload, why others can't be, and how many passed the rules,
  /// including any beyond the free slots, which are named in the notice and not staged.
  struct Staging: Sendable {
    var staged: [Staged] = []
    var problems: [String] = []
    var accepted = 0
  }

  /// Adds files to the open assistant's draft as the web composer does: every file that can't be
  /// attached is named in one notice, with its size and the limit, and the rest upload in order.
  /// Checking and copying the files runs off the main actor: a large PDF or video-sized copy would
  /// otherwise hold up typing and scrolling while it lands.
  func attach(urls: [URL], problems earlier: [String] = []) async {
    guard let store, !urls.isEmpty || !earlier.isEmpty, let id = store.selectedBotId else { return }
    if let reason = store.attachUnavailable(id) { notice = [reason]; return }
    let slots = store.attachmentSlots(id), generation = store.generation
    let staging = await Task.detached(priority: .userInitiated) { Self.stageCopies(of: urls, slots: slots) }.value
    await finish(staging, botId: id, problems: earlier, generation: generation)
  }
  /// Attaches images that exist only in memory: a paste, a new photo or a library pick. Each gets
  /// a readable name, such as "Pasted image 14.03.22.png", and formats the server cannot take,
  /// such as HEIC, are converted. Conversion and the write run off the main actor, straight into
  /// each image's private upload folder, so an image is written once and never copied again.
  func attach(images: [Data], named prefix: String) async {
    guard !images.isEmpty, let store, let id = store.selectedBotId else { return }
    if let reason = store.attachUnavailable(id) { notice = [reason]; return }
    let slots = store.attachmentSlots(id), generation = store.generation
    let now = Date()
    let staging = await Task.detached(priority: .userInitiated) { Self.stageImages(images, named: prefix, at: now, slots: slots) }.value
    await finish(staging, botId: id, problems: [], generation: generation)
  }
  /// Attaches images picked to files on disk, as the photo library hands them over: each is moved
  /// or converted straight from its file, so a full-size photo never sits in memory as a whole. The
  /// picked files belong to the caller, which removes what is left of them once this returns.
  func attach(imageFiles: [URL], named prefix: String) async {
    guard !imageFiles.isEmpty, let store, let id = store.selectedBotId else { return }
    if let reason = store.attachUnavailable(id) { notice = [reason]; return }
    let slots = store.attachmentSlots(id), generation = store.generation
    let now = Date()
    let staging = await Task.detached(priority: .userInitiated) {
      Self.stageImageFiles(imageFiles, named: prefix, at: now, slots: slots)
    }.value
    await finish(staging, botId: id, problems: [], generation: generation)
  }
  /// Queues what staging produced and names every problem. Another account, chat, or expired
  /// session meanwhile gets none of it, and the free slots are counted again, since another file
  /// may have joined while these copied.
  func finish(_ staging: Staging, botId id: String, problems earlier: [String], generation: UUID) async {
    guard let store, store.generation == generation, !store.sessionExpired, store.selectedBotId == id else {
      Self.discard(staging.staged)
      return
    }
    if let reason = store.attachUnavailable(id) {
      Self.discard(staging.staged)
      notice = [reason]
      return
    }
    var problems = earlier + staging.problems
    let room = max(0, store.attachmentSlots(id))
    let kept = Array(staging.staged.prefix(room))
    Self.discard(Array(staging.staged.dropFirst(room)))
    for file in kept {
      var upload = AttachmentUpload(botId: id, url: file.url, name: file.name, mime: file.mime, size: file.size)
      do { try preserve(&upload) }
      catch { problems.append("\(file.name) can only upload while the app stays open.") }
      items.append(upload)
    }
    let over = staging.accepted - kept.count
    if over > 0 {
      problems.append("A message can carry up to \(UploadRules.maxAttachments) attachments, so \(over) of these \(over == 1 ? "wasn't" : "weren't") added.")
    }
    notice = problems
    if !kept.isEmpty { saveQueue(); await drain() }
  }
  nonisolated private static func discard(_ files: [Staged]) {
    for file in files { try? FileManager.default.removeItem(at: file.url.deletingLastPathComponent()) }
  }
  /// Checks each picked file against the upload rules and copies up to `slots` of them: the picked
  /// file may be gone once the picker closes, so each uploads from a private copy.
  /// A copy `fileImporter` made for this app in its temporary Inbox is moved instead of copied, and
  /// removed whatever happens to it, since nothing else ever empties that folder. Any other file, such
  /// as one in another app's provider, is read in place under its security scope and left alone.
  nonisolated static func stageCopies(of urls: [URL], slots: Int) -> Staging {
    var staging = Staging()
    for url in urls {
      let importerCopy = isImporterCopy(url)
      let accessed = url.startAccessingSecurityScopedResource()
      defer {
        if accessed { url.stopAccessingSecurityScopedResource() }
        if importerCopy { try? FileManager.default.removeItem(at: url) }
      }
      let name = url.lastPathComponent
      do {
        let resource = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
        let size = resource.fileSize ?? 0
        let mime: String
        switch UploadRules.prepare(name: name, mime: UploadRules.mime(of: url, contentType: resource.contentType), size: size) {
        case .failure(let problem): staging.problems.append(problem.message); continue
        case .success(let value): mime = value
        }
        staging.accepted += 1
        guard staging.accepted <= slots else { continue }
        let directory = try uploadFolder("upload-")
        let copy = directory.appendingPathComponent(name)
        do {
          if importerCopy { try FileManager.default.moveItem(at: url, to: copy) } else { try FileManager.default.copyItem(at: url, to: copy) }
        } catch { try? FileManager.default.removeItem(at: directory); throw error }
        staging.staged.append(Staged(url: copy, name: name, mime: mime, size: size))
      } catch {
        staging.problems.append("\(name) can't be attached. \(error.localizedDescription)")
      }
    }
    return staging
  }
  /// Converts each image the server cannot take and writes it once, into its own upload folder.
  nonisolated static func stageImages(_ images: [Data], named prefix: String, at now: Date, slots: Int) -> Staging {
    var staging = Staging()
    for (index, data) in images.enumerated() {
      do {
        let image = try ShareImage.prepare(data)
        let name = UploadRules.imageName(prefix, at: now, index: index, ext: image.ext)
        let mime: String
        switch UploadRules.prepare(name: name, mime: UploadRules.mime(of: URL(fileURLWithPath: name), contentType: nil), size: image.data.count) {
        case .failure(let problem): staging.problems.append(problem.message); continue
        case .success(let value): mime = value
        }
        staging.accepted += 1
        guard staging.accepted <= slots else { continue }
        let directory = try uploadFolder("image-")
        let url = directory.appendingPathComponent(name)
        do { try image.data.write(to: url, options: .atomic) }
        catch { try? FileManager.default.removeItem(at: directory); throw error }
        staging.staged.append(Staged(url: url, name: name, mime: mime, size: image.data.count))
      } catch {
        let name = UploadRules.imageName(prefix, at: now, index: index, ext: "png")
        staging.problems.append(data.count > UploadRules.maxBytes
          ? "\(name) is \(UploadRules.formatBytes(data.count)). Each attachment can be up to \(UploadRules.formatBytes(UploadRules.maxBytes))."
          : "\(name) can't be attached. Use \(UploadRules.kinds).")
      }
    }
    return staging
  }
  /// Whether `url` is a copy the system picker left in this app's `tmp/<bundle id>-Inbox`.
  nonisolated static func isImporterCopy(_ url: URL, temporary: URL = FileManager.default.temporaryDirectory) -> Bool {
    guard url.isFileURL else { return false }
    let root = temporary.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    let parts = url.resolvingSymlinksInPath().standardizedFileURL.pathComponents
    guard parts.count > root.count + 1, Array(parts.prefix(root.count)) == root else { return false }
    return parts[root.count].hasSuffix("-Inbox")
  }
  /// Moves or converts each picked image file into its own upload folder; see `UploadImageFile`.
  nonisolated static func stageImageFiles(_ files: [URL], named prefix: String, at now: Date, slots: Int) -> Staging {
    var staging = Staging()
    for (index, file) in files.enumerated() {
      var directory: URL?
      do {
        let folder = try uploadFolder("image-")
        directory = folder
        let image = try UploadImageFile.prepare(file, into: folder) { UploadRules.imageName(prefix, at: now, index: index, ext: $0) }
        let mime: String
        switch UploadRules.prepare(name: image.name, mime: UploadRules.mime(of: image.url, contentType: nil), size: image.size) {
        case .failure(let problem):
          try? FileManager.default.removeItem(at: folder)
          staging.problems.append(problem.message)
          continue
        case .success(let value): mime = value
        }
        staging.accepted += 1
        guard staging.accepted <= slots else { try? FileManager.default.removeItem(at: folder); continue }
        staging.staged.append(Staged(url: image.url, name: image.name, mime: mime, size: image.size))
      } catch {
        if let directory { try? FileManager.default.removeItem(at: directory) }
        let name = UploadRules.imageName(prefix, at: now, index: index, ext: "png")
        let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        staging.problems.append(size > UploadRules.maxBytes
          ? "\(name) is \(UploadRules.formatBytes(size)). Each attachment can be up to \(UploadRules.formatBytes(UploadRules.maxBytes))."
          : "\(name) can't be attached. Use \(UploadRules.kinds).")
      }
    }
    return staging
  }
  nonisolated private static func uploadFolder(_ prefix: String) throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(prefix + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }
  /// Cancels a file still uploading, or removes one that failed.
  func remove(_ id: UUID) {
    tasks.removeValue(forKey: id)?.cancel()
    forget(id)
  }
  /// Drops a file's entry and private copy without touching its upload, which may be the caller.
  private func forget(_ id: UUID) {
    guard let upload = items.first(where: { $0.id == id }) else { return }
    let folder = upload.url.deletingLastPathComponent()
    if folder.lastPathComponent == id.uuidString || folder.lastPathComponent.hasPrefix("upload-") ||
      folder.lastPathComponent.hasPrefix("image-") {
      try? FileManager.default.removeItem(at: folder)
    }
    items.removeAll { $0.id == id }
    saveQueue()
  }
  /// Another account or a sign-out: nothing of the old one keeps uploading.
  func reset() {
    activeBotId = nil
    if let directory { try? FileManager.default.removeItem(at: directory) }
    directory = nil
    for id in items.map(\.id) { remove(id) }
    notice = []
  }
  func retry(_ uploadId: UUID) async {
    guard let index = items.firstIndex(where: { $0.id == uploadId }), items[index].status == .failed else { return }
    items[index].status = .queued
    items[index].progress = 0
    items[index].error = nil
    await drain()
  }
  /// Uploads queued files one at a time, in the order they were added. A failed attempt always
  /// waits for explicit Retry; a file queued while disconnected starts once the connection returns.
  func drain() async {
    guard let store, !uploading, store.connected, store.api != nil, items.contains(where: { $0.status == .queued }) else { return }
    let currentGeneration = store.generation
    defer { if currentGeneration == store.generation { activeBotId = nil } }
    while currentGeneration == store.generation, store.connected, let next = items.first(where: { $0.status == .queued }) {
      activeBotId = next.botId
      let task = Task { await self.upload(next.id) }
      tasks[next.id] = task
      await task.value
      tasks[next.id] = nil
    }
  }
  private func upload(_ uploadId: UUID) async {
    guard let store, let api = store.api, let index = items.firstIndex(where: { $0.id == uploadId }) else { return }
    let upload = items[index]
    items[index].status = .uploading
    items[index].progress = 0
    items[index].error = nil
    let currentGeneration = store.generation
    do {
      // Stream the multipart body from a temporary file so large uploads never sit whole in memory.
      var file = try await api.upload(botId: upload.botId, name: upload.name, mime: upload.mime, fileURL: upload.url, uploadId: upload.id) { [weak self] sent in
        guard let self, currentGeneration == self.store?.generation, let index = self.items.firstIndex(where: { $0.id == uploadId })
        else { return }
        self.items[index].record(sent: sent)
      }
      guard currentGeneration == store.generation, items.contains(where: { $0.id == uploadId }) else { return }
      if file.size == nil { file.size = upload.size }
      // No network replay: Retry uploads only this file and never sends the message.
      try await store.attachUploaded(file, botId: upload.botId) { self.forget(uploadId) }
    } catch is CancellationError {
      // Removing a file drops its entry first. One still here was cut off, as when the same member signs in again,
      // so it waits for Retry instead of showing as uploading for good.
      guard currentGeneration == store.generation, let index = items.firstIndex(where: { $0.id == uploadId }) else { return }
      items[index].status = .failed
      items[index].error = api.retired ? AppStore.signInChanged : "This upload was interrupted. Retry it."
    } catch {
      guard currentGeneration == store.generation else { return }
      if let index = items.firstIndex(where: { $0.id == uploadId }) {
        items[index].status = .failed
        items[index].error = error.localizedDescription
      } else { store.report(error) }
    }
  }
}
