import SwiftUI

/// `@handle` mentions in a group chat message. A mention being typed is the word at the end of the
/// draft that starts with `@`; choosing a suggestion completes it as `@handle `.
enum GroupMentions {
  /// The handle characters completed after `@`. The server's `parseMentions` reads the same set except `.`.
  private static func handleCharacter(_ character: Character) -> Bool {
    character.isLetter || character.isNumber || character == "_" || character == "-" || character == "."
  }
  /// The partial handle after an `@` that ends the text and starts a word (or follows `(`, `[`, `{`), up to 63 chars, or nil.
  static func query(in text: String) -> String? {
    guard let at = text.lastIndex(of: "@") else { return nil }
    let partial = text[text.index(after: at)...]
    guard partial.count <= 63, partial.allSatisfy(handleCharacter) else { return nil }
    // An email address or a handle glued to a word is not a mention.
    if at > text.startIndex {
      let before = text[text.index(before: at)]
      guard before.isWhitespace || before == "(" || before == "[" || before == "{" else { return nil }
    }
    return String(partial)
  }
  /// Members whose handle or name starts with the partial handle, handle matches first.
  static func suggestions(for query: String, members: [GroupMember]) -> [GroupMember] {
    let needle = query.lowercased()
    let byHandle = members.filter { $0.handle.lowercased().hasPrefix(needle) }
    let byName = members.filter { member in
      guard !byHandle.contains(member) else { return false }
      let name = (member.display_name?.isEmpty == false ? member.display_name! : member.profile).lowercased()
      return name.split(whereSeparator: \.isWhitespace).contains { $0.hasPrefix(needle) }
    }
    return byHandle + byName
  }
  /// The text with the mention being typed completed for `member`, ready for the next word.
  static func insert(_ member: GroupMember, into text: String) -> String {
    guard query(in: text) != nil, let at = text.lastIndex(of: "@") else {
      let separator = text.isEmpty || text.last?.isWhitespace == true ? "" : " "
      return text + separator + "@" + member.handle + " "
    }
    return String(text[..<at]) + "@" + member.handle + " "
  }
}

/// Suggestions above the group composer while a mention is typed.
struct MentionSuggestions: View {
  var members: [GroupMember]
  var choose: (GroupMember) -> Void
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  /// How the row comes and goes above the box: rising into place, or a plain fade with Reduce Motion.
  static func transition(reduceMotion: Bool) -> AnyTransition {
    reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .bottom))
  }
  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(members, id: \.member_id) { member in
          Button { choose(member) } label: {
            HStack(spacing: 4) {
              Text("@" + member.handle).fontWeight(.semibold)
              if let name = member.display_name, name.caseInsensitiveCompare(member.handle) != .orderedSame {
                Text(name).foregroundStyle(Palette.secondaryText)
              }
            }.font(.footnote).padding(.horizontal, 12).frame(minHeight: 36)
              .background(Palette.raised(scheme), in: Capsule())
              .overlay(Capsule().stroke(Palette.line, lineWidth: 1))
              // The chip keeps its compact look inside a full 44-point target.
              .frame(minHeight: 44).contentShape(Rectangle())
          }.buttonStyle(.plain)
            .accessibilityLabel("Mention \(member.display_name ?? member.profile)").accessibilityIdentifier("mention.\(member.handle)")
        }
      }
    }
    // Narrowing the handle reshuffles the chips in place rather than snapping.
    .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: members.map(\.member_id))
    .accessibilityElement(children: .contain).accessibilityLabel("Mention suggestions")
  }
}

/// A room change announced on the app event stream: `event: group` with the room and its latest
/// sequence number. While at least one stream asks for a room, the server watches the room's state.
struct GroupNotice: Decodable, Equatable {
  var roomId: String
  var latestSeq: Int
  /// Whether this notice means the open room changed. The server announces new events and driver
  /// status changes alike, such as a decision becoming pending, sometimes at the sequence already
  /// loaded, and suppresses unchanged snapshots itself, so any valid notice for the room reloads it.
  static func news(_ notice: GroupNotice?, room: String) -> Bool {
    guard let notice else { return false }
    return notice.roomId == room && notice.latestSeq >= 0
  }
  /// Reads the notice from one event's name and data line.
  static func parse(event: String, data: String) -> GroupNotice? {
    guard event == "group" else { return nil }
    return try? JSONDecoder().decode(GroupNotice.self, from: Data(data.utf8))
  }
}

extension View {
  /// Follows the room's notices on the app event stream while the app is active. Each notice for
  /// the room, of new events or a status change, calls `changed`. A slow poll elsewhere covers a stream that fails unnoticed.
  func watchingGroup(_ roomId: String, changed: @escaping () async -> Void) -> some View {
    modifier(GroupWatch(roomId: roomId, changed: changed))
  }
}
struct GroupWatch: ViewModifier {
  var roomId: String
  var changed: () async -> Void
  @Environment(AppStore.self) private var store
  @Environment(\.scenePhase) private var scenePhase

  static func taskId(store: AppStore, roomId: String, active: Bool) -> String {
    "\(store.scope ?? "")|\(store.generation.uuidString)|\(roomId)|\(active)|\(!store.sessionExpired)|\(!store.deviceOffline)"
  }

  static func eventPath(roomId: String) -> String {
    "/api/events?group=\(APIClient.component(roomId))&ping=10"
  }

  @MainActor static func run(
    store: AppStore,
    api: APIClient,
    roomId: String,
    changed: @escaping () async -> Void
  ) async {
    var failures = 0
    while !Task.isCancelled, !store.sessionExpired, !store.deviceOffline, store.api === api {
      do {
        let stream = try await api.events(eventPath(roomId: roomId))
        guard !Task.isCancelled, !store.sessionExpired, !store.deviceOffline, store.api === api else {
          stream.task.cancel()
          return
        }
        let openedAt = store.now()
        var pingInterval = SSESupport.legacyPingInterval
        var recovered = false
        let watchdog = SSESilenceWatchdog(
          timeout: SSESupport.silenceTimeout(pingInterval: pingInterval)
        ) {
          stream.task.cancel()
        }
        defer { watchdog.stop() }
        // Notices sent before the subscription are lost, so connecting counts as one.
        await changed()
        guard !Task.isCancelled, !store.sessionExpired, !store.deviceOffline, store.api === api else {
          stream.task.cancel()
          return
        }
        var event = ""
        for try await line in stream.lines {
          guard !Task.isCancelled, !store.sessionExpired, !store.deviceOffline, store.api === api else {
            stream.task.cancel()
            return
          }
          let heardAt = store.now()
          watchdog.heard()
          if line.hasPrefix("event:") {
            event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
          } else if line.hasPrefix("data:") {
            let data = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
            if event == "ping" || line == "data: ping" {
              if let seconds = Int(data), (1...60).contains(seconds) {
                pingInterval = .seconds(seconds)
                watchdog.updateTimeout(SSESupport.silenceTimeout(pingInterval: pingInterval))
              }
            } else if GroupNotice.news(GroupNotice.parse(event: event, data: data), room: roomId) {
              await changed()
            }
            event = ""
            if !recovered, SSESupport.shouldResetFailures(
              openedAt: openedAt,
              now: heardAt,
              pingInterval: pingInterval
            ) {
              recovered = true
              failures = 0
            }
          }
        }
      } catch {}
      guard !Task.isCancelled, !store.sessionExpired, !store.deviceOffline, store.api === api else { return }
      failures += 1
      try? await SSESupport.sleep(failures: failures)
    }
  }

  func body(content: Content) -> some View {
    content.task(id: Self.taskId(store: store, roomId: roomId, active: scenePhase == .active)) {
      guard scenePhase == .active, !store.sessionExpired, !store.deviceOffline, let api = store.api else { return }
      await Self.run(store: store, api: api, roomId: roomId, changed: changed)
    }
  }
}

/// Runs refreshes one at a time. One asked for while another runs waits for it, then runs in a task
/// of its own with the work it brought, so the stream, the fallback poll and actions never overlap,
/// the latest snapshot lands last, and a caller that was cancelled meanwhile, as an old room's
/// watch, never swallows a fresh caller's refresh. Callers that ask while one is already queued
/// join that one.
@MainActor final class SerialRefresh {
  private var tail: Task<Void, Never>?
  private var queued: (id: Int, task: Task<Void, Never>)?
  private var next = 0
  /// Callers waiting behind a refresh that is running.
  private(set) var waiting = 0
  func run(_ work: @escaping @MainActor () async -> Void) async {
    if let queued {
      waiting += 1
      await queued.task.value
      waiting -= 1
      return
    }
    next += 1
    let id = next, previous = tail
    let task = Task { @MainActor [weak self] in
      await previous?.value
      if self?.queued?.id == id { self?.queued = nil }
      await work()
    }
    tail = task
    if previous != nil { queued = (id, task); waiting += 1 }
    await task.value
    if previous != nil { waiting -= 1 }
    if tail == task { tail = nil }
  }
}
