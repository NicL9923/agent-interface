import Foundation

/// The granted folders this run holds open. A handle is kept across policy changes and retries, so
/// a different folder that appears at a granted path is never adopted on its own. Not thread safe:
/// the app uses it from the main actor.
public final class FolderBook {
  public static let releaseHold: TimeInterval = 30

  private var open: [String: FolderHandle] = [:]
  private var shared: [String: FolderHandle.Identity] = [:]
  private var suspendedUntil: [String: Date] = [:]
  private let now: () -> Date

  public init(now: @escaping () -> Date = Date.init) {
    self.now = now
  }

  /// Drops open descriptors below `volumePath` so the volume can eject cleanly, while keeping each
  /// folder's shared identity and preventing immediate reopening during the eject window.
  @discardableResult
  public func release(under volumePath: String) -> Bool {
    let target = Self.volumeComponents(volumePath)
    guard !target.isEmpty else { return false }
    let deadline = now().addingTimeInterval(Self.releaseHold)
    var released = false
    for path in Set(open.keys).union(shared.keys) where Self.isUnder(path, volume: target) {
      if open.removeValue(forKey: path) != nil { released = true }
      suspendedUntil[path] = deadline
    }
    return released
  }

  /// Clears eject holds after macOS announces a mount or unmount so returning drives reopen promptly.
  public func volumeDidChange(under volumePath: String? = nil) {
    guard let volumePath else {
      suspendedUntil.removeAll()
      return
    }
    let target = Self.volumeComponents(volumePath)
    guard !target.isEmpty else {
      suspendedUntil.removeAll()
      return
    }
    suspendedUntil = suspendedUntil.filter { !Self.isUnder($0.key, volume: target) }
  }

  /// Opens what can be opened, such as a drive mounted since the last try, and says why the rest
  /// cannot. `errors` is keyed by folder path.
  public func refresh(_ grants: [FolderGrant]) -> (handles: [FolderHandle], errors: [String: String]) {
    let current = now()
    let paths = Set(grants.map(\.path))
    // Removing a folder forgets it, so adding it again accepts whatever is there then.
    open = open.filter { paths.contains($0.key) }
    shared = shared.filter { paths.contains($0.key) }
    suspendedUntil = suspendedUntil.filter { paths.contains($0.key) && $0.value > current }
    var handles: [FolderHandle] = []
    var errors: [String: String] = [:]
    for grant in grants {
      if suspendedUntil[grant.path] != nil {
        open[grant.path] = nil
        errors[grant.path] = "The volume holding \(ActionError.quoted(grant.path)) is being ejected."
        continue
      }
      if let handle = open[grant.path], (try? handle.verify()) != nil {
        handles.append(handle)
        continue
      }
      open[grant.path] = nil
      do {
        let handle = try FolderHandle(name: grant.name, path: grant.path)
        if let before = shared[grant.path], before != handle.identity {
          throw ActionError(
            .notFound,
            "The folder at \(ActionError.quoted(grant.path)) is not the one you shared. Remove it and add it again.")
        }
        open[grant.path] = handle
        shared[grant.path] = handle.identity
        handles.append(handle)
      } catch {
        errors[grant.path] = (error as? ActionError)?.message ?? error.localizedDescription
      }
    }
    return (handles, errors)
  }

  private static func volumeComponents(_ volumePath: String) -> [String] {
    pathComponents(HostEnvironment.canonical(volumePath))
  }

  private static func isUnder(_ path: String, volume: [String]) -> Bool {
    FolderValidator.isInside(pathComponents(path), volume)
  }
}
