import CryptoKit
import SwiftUI

/// A deliberate, read-only snapshot, independent of the rotating list of recent chats.
/// Only the chat is encoded here. Files are optional, keyed by their opaque IDs.
struct OfflineCopy: Codable, Sendable {
  let savedAt: Date
  let chat: Conversation
  var expires: Date { savedAt.addingTimeInterval(BootSnapshot.maximumAge) }
  var files: [FileRef] {
    var seen = Set<String>()
    return chat.messages.flatMap { $0.files ?? [] }.filter { seen.insert($0.id).inserted }
  }
  init(_ conversation: Conversation, at date: Date) {
    savedAt = date
    let visible = OfflineLibrary.conversation(conversation, limit: conversation.messages.count)
    chat = Conversation(botId: visible.botId, sessionId: visible.sessionId, messages: visible.messages,
      activity: Activity(state: .disconnected), files: [])
  }
}

struct OfflineCopies: Sendable {
  static let budget = 100 * 1024 * 1024
  let library: URL
  let botId: String
  private var root: URL { library.deletingPathExtension().appendingPathExtension("kept") }
  private var folder: URL { root.appendingPathComponent(Self.key(botId), isDirectory: true) }
  private var index: URL { folder.appendingPathComponent("chat.json") }
  private func file(_ id: String) -> URL { folder.appendingPathComponent(Self.key(id)) }
  private static func key(_ id: String) -> String {
    SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
  }
  private static func size(_ url: URL) -> Int {
    (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
  }
  func size(of fileId: String) -> Int? {
    let url = file(fileId)
    return try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize
  }
  func read(now: Date = Date()) -> OfflineCopy? {
    guard Self.size(index) <= OfflineLibrary.maximumBytes,
      let data = try? Data(contentsOf: index),
      let copy = try? JSONDecoder().decode(OfflineCopy.self, from: data),
      copy.chat.botId == botId, now < copy.expires else { return nil }
    return copy
  }
  @concurrent func load() async -> OfflineCopy? { read() }
  @concurrent func loadFile(_ id: String) async -> Data? { try? data(id) }
  func data(_ id: String) throws -> Data {
    guard read()?.files.contains(where: { $0.id == id }) == true else { throw CocoaError(.fileNoSuchFile) }
    return try Data(contentsOf: file(id), options: .mappedIfSafe)
  }
  func remove(_ id: String? = nil) throws {
    let url = id.map(file) ?? folder
    if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
  }
  /// Only the main actor commits a staged file, after verifying this session still owns it.
  /// No background write can recreate a folder removed by signing out.
  @concurrent static func stage(_ data: Data) async throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try data.write(to: url, options: [.atomic, .completeFileProtection])
    return url
  }
  @concurrent static func stage(_ copy: OfflineCopy) async throws -> URL {
    let data = try JSONEncoder().encode(copy)
    guard data.count <= OfflineLibrary.maximumBytes else {
      throw APIError(message: "This chat exceeds 2 MB. Open a smaller window of messages.", status: 0)
    }
    return try await stage(data)
  }
  static func pruneExpired(library: URL, now: Date = Date()) {
    let fm = FileManager.default
    let root = library.deletingPathExtension().appendingPathExtension("kept")
    guard let directories = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else { return }
    for directory in directories {
      let manifest = directory.appendingPathComponent("chat.json")
      if let modified = try? manifest.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
        now.timeIntervalSince(modified) >= BootSnapshot.maximumAge {
        try? fm.removeItem(at: directory)
      }
    }
  }
  func usage(now: Date = Date()) throws -> Int {
    let fm = FileManager.default
    if !fm.fileExists(atPath: root.path) { return 0 }
    var total = 0
    for directory in try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
      let manifest = directory.appendingPathComponent("chat.json")
      if let modified = try? manifest.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
        now.timeIntervalSince(modified) >= BootSnapshot.maximumAge {
        try fm.removeItem(at: directory)
        continue
      }
      total += try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
        .reduce(0) { $0 + Self.size($1) }
    }
    return total
  }
  func install(_ staged: URL, fileId: String? = nil) throws {
    let fm = FileManager.default
    let destination = fileId.map(file) ?? index
    let used = try usage()
    guard used - Self.size(destination) + Self.size(staged) <= Self.budget else {
      throw APIError(message: "Offline storage is full. Remove an offline copy first.", status: 0)
    }
    if let fileId {
      guard read()?.files.contains(where: { $0.id == fileId }) == true else { throw CocoaError(.fileNoSuchFile) }
    } else {
      try remove()
      try fm.createDirectory(at: folder, withIntermediateDirectories: true)
      var container = root
      var flags = URLResourceValues()
      flags.isExcludedFromBackup = true
      try container.setResourceValues(flags)
    }
    try fm.moveItem(at: staged, to: destination)
  }
}

struct OfflineCopyView: View {
  var bot: Bot
  @Environment(AppStore.self) private var store
  @State private var copy: OfflineCopy?
  @State private var sizes: [String: Int] = [:]
  @State private var used = 0
  @State private var busy = false
  @State private var problem: String?
  @State private var preview: PreviewFile?
  private var disk: OfflineCopies? {
    guard !store.sessionExpired, store.knownBot(bot.id) != nil, let url = store.offlineURL else { return nil }
    return OfflineCopies(library: url, botId: bot.id)
  }
  var body: some View {
    List {
      if let disk {
        Section {
          if let copy {
            Text("Saved \(copy.savedAt.formatted())")
            Text("Expires \(copy.expires.formatted())").foregroundStyle(Palette.secondaryText)
            Button("Remove offline copy", role: .destructive) {
              run(disk) { try disk.remove() }
            }.accessibilityIdentifier("removeOfflineCopy")
          } else {
            Button("Keep this chat offline") {
              guard let chat = store.conversation, chat.botId == bot.id else { return }
              run(disk) { try await save(disk, chat: chat) }
            }.disabled(store.conversation?.botId != bot.id || !store.connected)
              .accessibilityIdentifier("saveOfflineCopy")
          }
          if busy { ProgressView() }
          if let problem { Text(problem).foregroundStyle(Palette.danger) }
        } footer: {
          Text("Keeps the loaded messages for seven days on this device. Choose files separately. Signing out removes your copies. \(bytes(used)) of \(bytes(OfflineCopies.budget)) used.")
        }
        if let copy {
          if !copy.files.isEmpty {
            Section("Files") {
              ForEach(copy.files) { file in
                HStack {
                  if let size = sizes[file.id] {
                    Button(file.name) {
                      run(disk) {
                        let data = try disk.data(file.id)
                        let url = try await AppStore.writePreview(data, named: file.name)
                        guard self.disk?.library == disk.library else {
                          try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
                          return
                        }
                        preview = PreviewFile(url: url)
                      }
                    }
                    Spacer()
                    Text(bytes(size)).font(.caption)
                    Button(role: .destructive) { run(disk) { try disk.remove(file.id) } } label: {
                      Image(systemName: "trash")
                    }.accessibilityLabel("Remove \(file.name) from this device")
                  } else {
                    Text(file.name)
                    Spacer()
                    Button("Download") { run(disk) { try await download(file, disk) } }
                      .disabled(!store.connected).accessibilityLabel("Download \(file.name)")
                  }
                }.buttonStyle(.borderless)
              }
            }
          }
          Section("Saved messages") {
            ForEach(copy.chat.messages) { message in
              VStack(alignment: .leading, spacing: 5) {
                Text(message.sender?.name ?? (message.role == "assistant" ? bot.name : "Household")).font(.caption.bold())
                Text(message.text).textSelection(.enabled)
              }
            }
          }
        }
      }
    }
    .disabled(busy)
    .navigationTitle("Keep offline")
    .sheet(item: $preview) { FilePreview(file: $0).ignoresSafeArea() }
    .task(id: disk?.library) { if let disk { refresh(disk) } }
    .task(id: copy?.expires) {
      guard let expiry = copy?.expires else { return }
      try? await Task.sleep(for: .seconds(max(0, expiry.timeIntervalSinceNow)))
      if !Task.isCancelled, let disk { refresh(disk) }
    }
  }
  private func bytes(_ size: Int) -> String {
    ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .binary)
  }
  private func refresh(_ disk: OfflineCopies) {
    copy = disk.read()
    sizes = [:]
    for file in copy?.files ?? [] { sizes[file.id] = disk.size(of: file.id) }
    used = (try? disk.usage()) ?? 0
  }
  private func run(_ disk: OfflineCopies, _ action: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }
    busy = true
    problem = nil
    Task {
      defer { busy = false }
      do { try await action() }
      catch {
        if (error as? APIError)?.isSessionExpired == true { store.report(error) }
        problem = error.localizedDescription
      }
      if self.disk?.library == disk.library { refresh(disk) }
    }
  }
  private func save(_ disk: OfflineCopies, chat: Conversation) async throws {
    let url = try await OfflineCopies.stage(OfflineCopy(chat, at: Date()))
    defer { try? FileManager.default.removeItem(at: url) }
    guard self.disk?.library == disk.library else { return }
    try disk.install(url)
    store.saveOfflineLibrary(immediately: true)
  }
  private func download(_ file: FileRef, _ disk: OfflineCopies) async throws {
    guard let api = store.api else { return }
    if let size = file.size, size > OfflineCopies.budget - used {
      throw APIError(message: "This file needs more offline storage than is available.", status: 0)
    }
    let data = try await api.file("/api/files/\(APIClient.component(file.id))")
    if let expected = file.size, expected != data.count {
      throw APIError(message: "The file changed. Refresh the chat and try again.", status: 0)
    }
    let url = try await OfflineCopies.stage(data)
    defer { try? FileManager.default.removeItem(at: url) }
    guard self.disk?.library == disk.library else { return }
    try disk.install(url, fileId: file.id)
  }
}
