import Foundation

/// The granted folders this run holds open. A handle is kept across policy changes and retries, so
/// a different folder that appears at a granted path is never adopted on its own. Not thread safe:
/// the app uses it from the main actor.
public final class FolderBook {
  private var open: [String: FolderHandle] = [:]
  private var shared: [String: FolderHandle.Identity] = [:]
  public init() {}

  /// Opens what can be opened, such as a drive mounted since the last try, and says why the rest
  /// cannot. `errors` is keyed by folder path.
  public func refresh(_ grants: [FolderGrant]) -> (handles: [FolderHandle], errors: [String: String]) {
    let paths = Set(grants.map(\.path))
    // Removing a folder forgets it, so adding it again accepts whatever is there then.
    open = open.filter { paths.contains($0.key) }
    shared = shared.filter { paths.contains($0.key) }
    var handles: [FolderHandle] = []
    var errors: [String: String] = [:]
    for grant in grants {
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
}
