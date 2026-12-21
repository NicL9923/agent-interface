import CryptoKit
import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// A bounded read-only copy for this installation and this exact sign-in session.
/// Secure prompts, tool output, draft/admission state, and credentials never enter it.
struct OfflineLibrary: Codable {
  var savedAt: Date
  var bootstrap: Bootstrap
  var conversations: [String: Conversation]
  var selected: String?
  var capturedAt: [String: Date]
  /// Assistants an unconfirmed roster left out, on their last rows (`AppStore.unconfirmedDepartures`), so a
  /// launch keeps their chats until a connected roster says they left. A library from before omits it.
  var departed: [String: Bot]?
  init(savedAt: Date, bootstrap: Bootstrap, conversations: [String: Conversation], selected: String? = nil,
       capturedAt: [String: Date]? = nil, departed: [String: Bot]? = nil) {
    self.savedAt = savedAt; self.bootstrap = bootstrap; self.conversations = conversations; self.selected = selected
    self.capturedAt = capturedAt ?? conversations.mapValues { _ in savedAt }
    self.departed = departed
  }
  static let maximumBytes = 2 * 1024 * 1024
  static let maximumChats = 5

  static var root: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("OfflineLibrary", isDirectory: true)
  }
  static func url(origin: String, token: String, root: URL = Self.root) -> URL {
    func digest(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined() }
    return root.appendingPathComponent(digest(origin), isDirectory: true).appendingPathComponent(digest(token) + ".json")
  }
  static func removeOriginDirectory(origin: String, root: URL = Self.root) {
    let digest = SHA256.hash(data: Data(origin.utf8)).map { String(format: "%02x", $0) }.joined()
    try? FileManager.default.removeItem(at: root.appendingPathComponent(digest, isDirectory: true))
  }
  static func read(_ url: URL) -> Self? {
    guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
      size <= maximumBytes, let data = try? Data(contentsOf: url),
      var value = try? JSONDecoder().decode(Self.self, from: data),
      Date().timeIntervalSince(value.savedAt) < 7 * 24 * 3600
    else { return nil }
    value.conversations = value.conversations.filter { id, _ in
      value.capturedAt[id].map { Date().timeIntervalSince($0) < 7 * 24 * 3600 } ?? false
    }
    return value
  }
  /// `read` away from the main actor, so a launch with a full library keeps its first frames.
  @concurrent static func load(_ url: URL) async -> OfflineLibrary? { read(url) }
  static func sanitizedBot(_ bot: Bot) -> Bot {
    Bot(id: bot.id, name: bot.name, description: bot.description, model: bot.model,
      provider: bot.provider, shared: bot.shared, ownerId: bot.ownerId, avatar: bot.avatar,
      sessionId: bot.sessionId, activity: .disconnected, lastMessage: bot.lastMessage, harness: bot.harness)
  }
  static func sanitizedBootstrap(_ live: Bootstrap) -> Bootstrap {
    Bootstrap(user: live.user, household: [], preferences: live.preferences,
      bots: live.bots.map(sanitizedBot), capabilities: [:], connection: RuntimeStatus(connected: false), nativeApp: live.nativeApp)
  }
  static func conversation(_ value: Conversation) -> Conversation {
    conversation(value, limit: 100)
  }
  static func conversation(_ value: Conversation, limit: Int) -> Conversation {
    var copy = value
    copy.messages = Array(value.messages.filter {
      $0.isConversationVisible && !$0.isInternalActivity && !$0.isToolActivity && $0.toolCall == nil && !$0.id.hasSuffix("-inflight")
    }.suffix(limit)).map { message in
      Message(id: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
        sender: message.sender, files: message.files, origin: message.origin, interim: message.interim)
    }
    copy.attention = nil; copy.toolCalls = nil; copy.draft = nil; copy.readPosition = nil
    copy.activity = Activity(state: .disconnected)
    return copy
  }
  func encoded() -> Data? {
    var copy = self
    copy.bootstrap = Self.sanitizedBootstrap(bootstrap)
    copy.departed = departed?.mapValues(Self.sanitizedBot)
    copy.conversations = copy.conversations.mapValues(Self.conversation)
    copy.conversations = copy.conversations.filter { id, _ in
      copy.capturedAt[id].map { Date().timeIntervalSince($0) < 7 * 24 * 3600 } ?? false
    }
    copy.capturedAt = copy.capturedAt.filter { copy.conversations[$0.key] != nil }
    var data = try? JSONEncoder().encode(copy)
    while (data?.count ?? 0) > Self.maximumBytes, !copy.conversations.isEmpty {
      let discard = copy.conversations.keys.sorted().first { $0 != copy.selected } ?? copy.conversations.keys.sorted().first!
      copy.conversations[discard] = nil
      copy.capturedAt[discard] = nil
      data = try? JSONEncoder().encode(copy)
    }
    guard let data, data.count <= Self.maximumBytes else { return nil }
    return data
  }
  func write(_ url: URL) {
    if let data = encoded() { Self.install(data, at: url) }
  }
  static func install(_ data: Data, at url: URL) {
    do {
      try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      // Both `<tokenHash>.json` and `<tokenHash>.boot.json` share the `<tokenHash>.` prefix so
      // installing either preserves the other for the same token while cleaning up older tokens.
      let name = url.lastPathComponent
      let tokenPrefix = (name.split(separator: ".", maxSplits: 1).first.map(String.init) ?? url.deletingPathExtension().lastPathComponent) + "."
      for old in try FileManager.default.contentsOfDirectory(at: url.deletingLastPathComponent(), includingPropertiesForKeys: nil)
        where !old.lastPathComponent.hasPrefix(tokenPrefix) {
        try? FileManager.default.removeItem(at: old)
      }
      var directory = url.deletingLastPathComponent()
      var values = URLResourceValues(); values.isExcludedFromBackup = true
      try directory.setResourceValues(values)
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch { /* Offline reading is optional; live data and drafts remain authoritative. */ }
  }
}

/// A tiny, bounded synchronous snapshot hydrated on Frame 0 during `AppStore.init` so reopening the
/// app paints the real household and selected conversation immediately with zero `LaunchStateView`
/// flash. Scoped to the exact server origin + session token, expiry-checked before hydration, and
/// purged atomically alongside `OfflineLibrary` on sign-out, account switch, or session expiry.
struct BootSnapshot: Codable {
  var savedAt: Date
  var bootstrap: Bootstrap
  var selected: String?
  var conversation: Conversation?
  var conversationCapturedAt: Date?
  var departed: [String: Bot]?

  static let maximumBytes = 256 * 1024
  static let maximumMessages = 20
  static let maximumAge: TimeInterval = 7 * 24 * 3600

  init(
    savedAt: Date,
    bootstrap: Bootstrap,
    selected: String? = nil,
    conversation: Conversation? = nil,
    conversationCapturedAt: Date? = nil,
    departed: [String: Bot]? = nil
  ) {
    self.savedAt = savedAt
    self.bootstrap = bootstrap
    self.selected = selected
    self.conversation = conversation
    self.conversationCapturedAt = conversationCapturedAt ?? (conversation != nil ? savedAt : nil)
    self.departed = departed
  }

  init(from library: OfflineLibrary) {
    let selectedChat = library.selected.flatMap { library.conversations[$0] }
    let capturedAt = library.selected.flatMap { library.capturedAt[$0] }
    self.init(
      savedAt: library.savedAt,
      bootstrap: library.bootstrap,
      selected: library.selected,
      conversation: selectedChat,
      conversationCapturedAt: capturedAt,
      departed: library.departed
    )
  }

  static func url(origin: String, token: String, root: URL = OfflineLibrary.root) -> URL {
    url(fromOfflineURL: OfflineLibrary.url(origin: origin, token: token, root: root))
  }

  static func url(fromOfflineURL offlineURL: URL) -> URL {
    offlineURL.deletingPathExtension().appendingPathExtension("boot.json")
  }

  func encoded(now: Date = Date()) -> Data? {
    var copy = self
    copy.bootstrap = OfflineLibrary.sanitizedBootstrap(bootstrap)
    copy.departed = departed?.mapValues(OfflineLibrary.sanitizedBot)
    if let chat = conversation,
      let captured = conversationCapturedAt,
      now.timeIntervalSince(captured) < Self.maximumAge
    {
      copy.conversation = OfflineLibrary.conversation(chat, limit: Self.maximumMessages)
      copy.conversationCapturedAt = captured
    } else {
      copy.conversation = nil
      copy.conversationCapturedAt = nil
    }
    var data = try? JSONEncoder().encode(copy)
    // Trim recent messages down before dropping the conversation so the roster still boots fast.
    while (data?.count ?? 0) > Self.maximumBytes, var chat = copy.conversation {
      if chat.messages.count <= 1 {
        copy.conversation = nil
        copy.conversationCapturedAt = nil
      } else {
        chat.messages = Array(chat.messages.suffix(chat.messages.count / 2))
        copy.conversation = chat
      }
      data = try? JSONEncoder().encode(copy)
    }
    guard let data, data.count <= Self.maximumBytes else { return nil }
    return data
  }

  func write(_ url: URL) {
    if let data = encoded() { OfflineLibrary.install(data, at: url) }
  }

  static func read(_ url: URL, now: Date = Date()) -> Self? {
    guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
      size <= maximumBytes,
      let data = try? Data(contentsOf: url),
      var value = try? JSONDecoder().decode(Self.self, from: data),
      now.timeIntervalSince(value.savedAt) < maximumAge
    else { return nil }
    if value.conversation != nil {
      let fresh = value.conversationCapturedAt.map { now.timeIntervalSince($0) < maximumAge } ?? false
      if !fresh {
        value.conversation = nil
        value.conversationCapturedAt = nil
      }
    }
    return value
  }
}


/// Owns debounce, background encoding and a deletion fence. Callers never coordinate writes.
@MainActor final class OfflineLibraryWriter {
  private let disk = Disk()
  private var pending: Task<Void, Never>?
  /// The debounce for a changed snapshot, so frequent polls write at most once per pause.
  var delay: Duration = .seconds(5)
  /// Scroll views being dragged or decelerating, as `OfflineWritesWaitForScroll` reports them.
  private var scrolls = 0
  /// A debounced write that came due while something scrolled. Encoding the library, hashing it and
  /// installing two files competes with the scroll for CPU and frames, so it waits for the scroll to
  /// settle. Its ticket still fences it: a newer snapshot or a removal meanwhile wins.
  private var deferred: (snapshot: OfflineLibrary, url: URL, ticket: Int)?
  var scrolling: Bool { scrolls > 0 }
  /// A scroll began or settled. The last one settling writes what waited for it.
  func scrollChanged(_ active: Bool) {
    scrolls = max(0, scrolls + (active ? 1 : -1))
    guard scrolls == 0, let deferred else { return }
    self.deferred = nil
    let disk = disk
    pending = Task {
      await Task.detached(priority: .utility) {
        disk.write(deferred.snapshot, at: deferred.url, ticket: deferred.ticket, force: false)
      }.value
    }
  }
  #if canImport(UIKit)
  @MainActor private final class BackgroundSaveTask {
    private var id: UIBackgroundTaskIdentifier = .invalid
    init(name: String) {
      id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
        self?.end()
      }
    }
    func end() {
      guard id != .invalid else { return }
      UIApplication.shared.endBackgroundTask(id)
      id = .invalid
    }
  }
  #endif
  /// Writes `snapshot` after the debounce, or now when `immediately`, as when the app leaves the
  /// screen or the account changes: those never wait for a scroll.
  func replace(_ snapshot: OfflineLibrary, at url: URL, immediately: Bool = false) {
    pending?.cancel()
    deferred = nil
    let ticket = disk.advance()
    let disk = disk, delay = delay
    #if canImport(UIKit)
    let backgroundTask = immediately ? BackgroundSaveTask(name: "SaveOfflineLibrary") : nil
    #endif
    pending = Task { [weak self] in
      #if canImport(UIKit)
      defer { backgroundTask?.end() }
      #endif
      if !immediately { try? await Task.sleep(for: delay) }
      guard !Task.isCancelled else { return }
      if !immediately, let self, self.scrolling {
        self.deferred = (snapshot, url, ticket)
        return
      }
      await Task.detached(priority: .utility) { disk.write(snapshot, at: url, ticket: ticket, force: immediately) }.value
    }
  }
  func remove(at url: URL, includingVoice: Bool = true) {
    pending?.cancel(); pending = nil
    deferred = nil
    disk.remove(url, includingVoice: includingVoice)
  }
  private final class Disk: @unchecked Sendable {
    private let lock = NSLock()
    private var ticket = 0
    private var fingerprint: Data?
    private var lastWrite = Date.distantPast
    private var lastURL: URL?
    func advance() -> Int { lock.withLock { ticket += 1; return ticket } }
    func remove(_ url: URL, includingVoice: Bool) {
      lock.withLock {
        ticket += 1; fingerprint = nil
        if includingVoice {
          try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        } else {
          try? FileManager.default.removeItem(at: url)
          try? FileManager.default.removeItem(at: BootSnapshot.url(fromOfflineURL: url))
        }
      }
    }
    func write(_ snapshot: OfflineLibrary, at url: URL, ticket expected: Int, force: Bool) {
      // Encoding and size reduction run outside the main actor and the filesystem fence.
      guard let data = snapshot.encoded() else { return }
      let bootData = BootSnapshot(from: snapshot).encoded()
      var content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
      content["savedAt"] = nil; content["capturedAt"] = nil
      let hash = (try? JSONSerialization.data(withJSONObject: content, options: [.sortedKeys])).map { Data(SHA256.hash(data: $0)) }
      lock.withLock {
        guard ticket == expected else { return }
        guard force || lastURL != url || fingerprint != hash || Date().timeIntervalSince(lastWrite) >= 3600 else { return }
        OfflineLibrary.install(data, at: url)
        if let bootData {
          OfflineLibrary.install(bootData, at: BootSnapshot.url(fromOfflineURL: url))
        }
        fingerprint = hash; lastWrite = Date(); lastURL = url
      }
    }
  }
}
