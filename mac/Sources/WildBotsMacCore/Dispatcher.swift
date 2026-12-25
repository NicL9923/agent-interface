import Darwin
import Foundation

/// Where this Mac keeps things, resolved to canonical paths.
public struct HostEnvironment: Sendable, Equatable {
  public var home: String
  /// Application Support/dev.agentinterface.mac: policy, journal, activity. Commands cannot touch it.
  public var appDataDir: String
  /// Parent of every command's private temporary folder.
  public var tempRoot: String
  public var developerDir: String?
  public var userName: String
  public var certificates: CertificateBundle?

  public init(
    home: String, appDataDir: String, tempRoot: String, developerDir: String?, userName: String = NSUserName(),
    certificates: CertificateBundle? = nil
  ) {
    self.home = home
    self.appDataDir = appDataDir
    self.tempRoot = tempRoot
    self.developerDir = developerDir
    self.userName = userName
    self.certificates = certificates
  }

  public static func defaultAppDataDir() throws -> String {
    let home = canonical(NSHomeDirectory())
    let support = home + "/Library/Application Support/" + ProtectedPaths.appSupportName
    try FileManager.default.createDirectory(atPath: support, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return canonical(support)
  }

  /// The real locations for the signed-in user. Creates the app's folders with owner-only access.
  public static func current() throws -> HostEnvironment {
    let home = canonical(NSHomeDirectory())
    let support = try defaultAppDataDir()
    let temp = canonical(NSTemporaryDirectory()) + "/" + ProtectedPaths.appSupportName + ".commands"
    try FileManager.default.createDirectory(atPath: temp, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    chmod(temp, 0o700)
    let canonicalTemp = canonical(temp)
    sweepTempRoot(canonicalTemp)
    // In the caches, not the app's data folder: commands read this one file.
    let caches = home + "/Library/Caches/" + ProtectedPaths.appSupportName
    try FileManager.default.createDirectory(atPath: caches, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let certificates = CertificateBundle(path: canonical(caches) + "/ca-roots.pem")
    certificates.exportInBackground()
    return HostEnvironment(
      home: home, appDataDir: support, tempRoot: canonicalTemp, developerDir: detectDeveloperDir(),
      certificates: certificates)
  }

  /// Removes leftover per-command temporary folders from previous runs.
  public static func sweepTempRoot(_ tempRoot: String) {
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(atPath: tempRoot) else { return }
    for entry in entries {
      try? fm.removeItem(atPath: tempRoot + "/" + entry)
    }
  }

  /// The active Xcode or Command Line Tools folder. Its `usr/bin` goes first on PATH, so `git` and
  /// `python3` run directly instead of through the `xcrun` shims, whose cache the sandbox denies.
  public static func detectDeveloperDir() -> String? {
    var candidates: [String] = []
    if let selected = try? FileManager.default.destinationOfSymbolicLink(atPath: "/private/var/db/xcode_select_link") {
      candidates.append(selected)
    }
    candidates += ["/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools"]
    return candidates.first { FileManager.default.isExecutableFile(atPath: $0 + "/usr/bin/git") }.map(canonical)
  }

  public static func canonical(_ path: String) -> String {
    guard let pointer = realpath(path, nil) else { return path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path }
    defer { free(pointer) }
    return String(cString: pointer)
  }

  /// A clean environment: nothing of the app's own environment reaches a command.
  public func commandEnvironment(tempDir: String, certificateBundle: String? = nil) -> [String: String] {
    var path: [String] = []
    if let developerDir { path.append(developerDir + "/usr/bin") }
    path += ToolFolders.pathEntries(home: home)
    path += ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    var variables = [
      "HOME": home, "USER": userName, "LOGNAME": userName, "SHELL": "/bin/zsh", "PATH": path.joined(separator: ":"),
      "TMPDIR": tempDir + "/", "LANG": "en_US.UTF-8", "TERM": "dumb", "PAGER": "cat", "GIT_PAGER": "cat",
      "GIT_TERMINAL_PROMPT": "0", "XDG_CACHE_HOME": tempDir + "/cache", "npm_config_cache": tempDir + "/npm-cache",
    ]
    if let certificateBundle {
      for name in CertificateBundle.variables { variables[name] = certificateBundle }
    }
    return variables
  }
}

/// What the dispatcher reads for each invocation. The app replaces it whenever the person
/// changes something, so a request always sees the policy as it is at that moment.
public struct LiveSnapshot: Sendable {
  public var policy: PolicyDocument
  /// Open handles for `policy.folders`, in the same order.
  public var folders: [FolderHandle]
  public var screenLocked: Bool
  public var screenPermission: ScreenPermission
  public init(policy: PolicyDocument, folders: [FolderHandle], screenLocked: Bool = false, screenPermission: ScreenPermission = .unknown) {
    self.policy = policy
    self.folders = folders
    self.screenLocked = screenLocked
    self.screenPermission = screenPermission
  }

  public var macState: MacState {
    MacState(
      paused: policy.paused, screenLocked: screenLocked, screenPermission: screenPermission,
      folders: policy.folders.map { .init(name: $0.name, path: $0.path) },
      grants: policy.grants.map { grant in
        .init(
          assistantId: grant.assistantId, abilities: Ability.allCases.filter { grant.abilities.contains($0) },
          unattended: grant.unattended)
      })
  }
}

public struct Screenshot: Sendable {
  public var png: Data
  public var width: Int
  public var height: Int
  public init(png: Data, width: Int, height: Int) {
    self.png = png
    self.width = width
    self.height = height
  }
}

public protocol ScreenshotProvider: Sendable {
  func capture(maxWidth: Int) async throws -> Screenshot
}

/// Decides whether an invocation may run, before any argument touches the disk.
public enum Authorizer {
  public static func evaluate(_ invocation: Invocation, snapshot: LiveSnapshot) -> Result<ActionRequest, ActionError> {
    guard let ability = ActionRequest.ability(for: invocation.action) else {
      return .failure(ActionError(.invalidArguments, "Unknown action \(invocation.action)."))
    }
    if snapshot.policy.paused {
      return .failure(ActionError(.paused, "Assistants are paused on this Mac."))
    }
    guard let grant = snapshot.policy.grant(for: invocation.assistantId), grant.abilities.contains(ability) else {
      return .failure(ActionError(.notAllowed, "This Mac has not allowed \(invocation.assistantName ?? invocation.assistantId) to \(describe(ability))."))
    }
    if invocation.scheduled && !grant.unattended {
      return .failure(
        ActionError(.unattendedNotAllowed, "This Mac allows \(grant.assistantName) only while someone is in a WildBots chat with it."))
    }
    let request: ActionRequest
    switch ActionRequest.parse(action: invocation.action, args: invocation.args) {
    case .success(let parsed): request = parsed
    case .failure(let error): return .failure(error)
    }
    if case .screenshot = request {
      if snapshot.screenLocked { return .failure(ActionError(.screenLocked, "The Mac's screen is locked.")) }
      if snapshot.screenPermission != .granted {
        return .failure(
          ActionError(.permissionNeeded, "WildBots needs Screen Recording permission in System Settings > Privacy & Security."))
      }
    }
    return .success(request)
  }

  static func describe(_ ability: Ability) -> String {
    switch ability {
    case .filesRead: return "read files"
    case .filesWrite: return "write files"
    case .run: return "run commands"
    case .screenshot: return "take screenshots"
    }
  }
}

public enum DispatchEvent: Sendable {
  case activeCount(Int)
  case recorded(ActivityEntry)
}

/// Answers invocations: journal first, then policy, then the action, at most four at once.
public final class Dispatcher: @unchecked Sendable {
  public static let maxConcurrent = 4

  private let journal: InvocationJournal
  private let activity: ActivityLog
  private let environment: HostEnvironment
  private let runner: CommandRunner
  private let screenshots: ScreenshotProvider?
  private let refreshScreenPermission: (@Sendable () -> ScreenPermission)?
  private let snapshot: @Sendable () -> LiveSnapshot
  private let onEvent: @Sendable (DispatchEvent) -> Void
  private let maxConcurrent: Int
  private final class PendingCancellation {
    let flag: CancellationFlag
    var waiters: Int
    var cancelled: CancellationFlag.Reason?
    init(flag: CancellationFlag, waiters: Int = 1) {
      self.flag = flag
      self.waiters = waiters
    }
  }

  /// An admitted action, with what it was allowed under.
  private struct Running {
    let flag: CancellationFlag
    let invocation: Invocation
    /// The folders it can reach: every one for a command's sandbox, the one holding its path for a
    /// file action.
    let folders: [String]

    init(flag: CancellationFlag, invocation: Invocation, request: ActionRequest, snapshot: LiveSnapshot, home: String) {
      self.flag = flag
      self.invocation = invocation
      switch request {
      case .screenshot: folders = []
      case .run: folders = snapshot.folders.map(\.path)
      case .readFile(let path, _, _): folders = Self.folder(holding: path, snapshot, home)
      case .writeFile(let path, _, _, _): folders = Self.folder(holding: path, snapshot, home)
      case .listDir(let path, _, _): folders = Self.folder(holding: path ?? snapshot.folders.first?.path ?? "", snapshot, home)
      }
    }

    /// Empty for a path that resolves to none, which the action itself refuses.
    private static func folder(holding path: String, _ snapshot: LiveSnapshot, _ home: String) -> [String] {
      (try? PathResolver.resolve(path, folders: snapshot.folders, home: home)).map { [$0.0.path] } ?? []
    }

    /// Whether `policy` would still let this action start with the access it has.
    func isAllowed(by policy: PolicyDocument) -> Bool {
      guard !policy.paused, let ability = ActionRequest.ability(for: invocation.action), let grant = policy.grant(for: invocation.assistantId),
        grant.abilities.contains(ability), grant.unattended || !invocation.scheduled
      else { return false }
      return Set(folders).isSubset(of: policy.folders.map(\.path))
    }
  }

  private let lock = NSCondition()
  private var running: [String: Running] = [:]
  private var pending: [String: PendingCancellation] = [:]
  /// Bumped by every `cancelAll`. An invocation admitted under a different value than it read
  /// its snapshot under was authorized before a Pause or Unlink, so it does not start.
  private var cancelEpoch = 0
  private var admitting = true

  public init(
    journal: InvocationJournal, activity: ActivityLog, environment: HostEnvironment, runner: CommandRunner = CommandRunner(),
    screenshots: ScreenshotProvider?, maxConcurrent: Int = Dispatcher.maxConcurrent,
    refreshScreenPermission: (@Sendable () -> ScreenPermission)? = nil,
    snapshot: @escaping @Sendable () -> LiveSnapshot, onEvent: @escaping @Sendable (DispatchEvent) -> Void = { _ in }
  ) {
    self.journal = journal
    self.activity = activity
    self.environment = environment
    self.runner = runner
    self.screenshots = screenshots
    self.maxConcurrent = maxConcurrent
    self.refreshScreenPermission = refreshScreenPermission
    self.snapshot = snapshot
    self.onEvent = onEvent
  }

  public var activeCount: Int { lock.withLock { running.count } }
  var pendingCount: Int { lock.withLock { pending.count } }

  /// Pre-registers a cancellation flag for an invocation before its task starts executing,
  /// so a `cancel` frame arriving before admission is never dropped.
  public func prepareCancellation(id: String) -> CancellationFlag {
    lock.withLock {
      if let existing = pending[id] {
        existing.waiters += 1
        return existing.flag
      }
      let flag = CancellationFlag()
      pending[id] = PendingCancellation(flag: flag)
      return flag
    }
  }

  private func resolveFlag(id: String, provided: CancellationFlag?) -> (flag: CancellationFlag, ownsPending: Bool) {
    if let provided {
      return (provided, true)
    }
    return lock.withLock {
      if let existing = pending[id] {
        return (existing.flag, true)
      }
      return (CancellationFlag(), false)
    }
  }

  private func releasePending(id: String, flag: CancellationFlag) {
    lock.withLock {
      guard let existing = pending[id], existing.flag === flag else { return }
      existing.waiters -= 1
      if existing.waiters <= 0 {
        pending[id] = nil
      }
    }
  }

  private func collectAndCancelFlagsLocked(clearPending: Bool) -> [CancellationFlag] {
    cancelEpoch += 1
    var flags = running.values.map(\.flag)
    for entry in pending.values {
      entry.cancelled = entry.cancelled ?? .paused
      if !flags.contains(where: { $0 === entry.flag }) {
        flags.append(entry.flag)
      }
    }
    if clearPending {
      pending.removeAll()
    }
    return flags
  }

  /// Stops every running or queued action, for Pause and when the link is revoked.
  public func cancelAll() {
    let flags = lock.withLock { collectAndCancelFlagsLocked(clearPending: false) }
    flags.forEach { $0.cancel(reason: .paused) }
  }

  /// Stops one running or queued action by ID without pausing the Mac or affecting other concurrent actions.
  public func cancel(id: String) {
    let flags = lock.withLock { () -> [CancellationFlag] in
      var matched: [CancellationFlag] = []
      if let entry = running[id] { matched.append(entry.flag) }
      if let entry = pending[id] {
        entry.cancelled = entry.cancelled ?? .cancelled
        if !matched.contains(where: { $0 === entry.flag }) {
          matched.append(entry.flag)
        }
      }
      return matched
    }
    flags.forEach { $0.cancel(reason: .cancelled) }
  }

  /// The person changed what assistants may do: stops each running action the new policy would not
  /// let start, including a command whose sandbox still holds a folder that was removed. Call it
  /// after `snapshot` returns the new policy.
  public func policyChanged() {
    let policy = snapshot().policy
    let flags = lock.withLock { running.values.filter { !$0.isAllowed(by: policy) }.map(\.flag) }
    flags.forEach { $0.cancel(reason: policy.paused ? .paused : .notAllowed) }
  }

  /// Unlinking or revocation: stops everything and admits nothing until `openAdmission()`. An invocation
  /// already past authorization when this lands is refused at admission, whatever its snapshot said.
  public func closeAdmission() {
    let flags = lock.withLock { () -> [CancellationFlag] in
      admitting = false
      return collectAndCancelFlagsLocked(clearPending: true)
    }
    flags.forEach { $0.cancel(reason: .paused) }
  }

  /// Linked again: actions may start.
  public func openAdmission() { lock.withLock { admitting = true } }

  /// Quitting: closes admission, waits up to `grace` for running actions to finish, then forces
  /// any remaining command process groups to exit with SIGKILL.
  public func stopAndWait(grace: TimeInterval = 0.5) {
    closeAdmission()
    let deadline = Date().addingTimeInterval(max(0, grace))
    lock.lock()
    while !running.isEmpty && Date() < deadline {
      lock.wait(until: deadline)
    }
    let stillRunning = !running.isEmpty
    lock.unlock()
    if stillRunning {
      runner.killAllLive()
      let killDeadline = Date().addingTimeInterval(0.5)
      lock.lock()
      while !running.isEmpty && Date() < killDeadline {
        lock.wait(until: killDeadline)
      }
      lock.unlock()
    }
  }

  static let stoppedBeforeStart = ActionError(
    .paused, "The action did not start because assistants were paused or this Mac was unlinked.")

  /// The result to send for an `invoke` or a malformed one; nil for any other message.
  public func handle(_ message: InboundMessage, cancel: CancellationFlag? = nil) async -> (id: String, outcome: ActionOutcome)? {
    switch message {
    case .invoke(let invocation):
      return (invocation.id, await handle(invocation, cancel: cancel))
    case .malformedInvoke(let malformed):
      defer {
        if let cancel { releasePending(id: malformed.id, flag: cancel) }
      }
      if let early = begin(id: malformed.id, fingerprint: malformed.fingerprint) { return (malformed.id, early) }
      let entry = ActivityEntry(
        id: malformed.id, at: Date(), assistantId: malformed.assistantId ?? "unknown", assistantName: nil, scheduled: false,
        action: "invalid", detail: "", outcome: malformed.error.code.rawValue, note: malformed.error.message)
      return (malformed.id, record(id: malformed.id, outcome: .failure(malformed.error), entry: entry))
    default:
      return nil
    }
  }

  /// An assistant the server refused for want of a grant. Nothing ran and nothing is journaled;
  /// the Activity list offers to allow it.
  public func recordAccessRequest(_ request: AccessRequest) {
    guard snapshot().policy.grant(for: request.assistantId)?.abilities.contains(request.ability) != true,
      activity.append(accessRequest: request), let entry = activity.entries.first
    else { return }
    onEvent(.recorded(entry))
  }

  /// Journals the ID before anything else happens. Returns the answer when the ID is not new.
  private func begin(id: String, fingerprint: String) -> ActionOutcome? {
    let lookup: InvocationJournal.Lookup
    do {
      lookup = try journal.begin(id: id, fingerprint: fingerprint)
    } catch {
      // Without a durable record the action could run twice, so it does not run at all.
      return .failure(ActionError(.failed, "This Mac could not record the action, so it did not run."))
    }
    switch lookup {
    case .mismatch:
      return .failure(ActionError(.invalidArguments, "Invocation \(id) was already used with different arguments."))
    case .inProgress:
      return .failure(ActionError(.inProgress, "This action is still running."))
    case .finished(let outcome):
      return outcome
    case .started:
      return nil
    }
  }

  public func handle(_ invocation: Invocation, cancel: CancellationFlag? = nil) async -> ActionOutcome {
    let (flag, ownsPending) = resolveFlag(id: invocation.id, provided: cancel)
    defer {
      if ownsPending {
        releasePending(id: invocation.id, flag: flag)
      }
    }
    if let early = begin(id: invocation.id, fingerprint: invocation.fingerprint) { return early }
    let started = Date()
    // Read before the snapshot: a Pause that lands after this changes it, whatever the snapshot says.
    let epoch = lock.withLock { cancelEpoch }
    var current = snapshot()
    if invocation.action == "screenshot", let refresh = refreshScreenPermission {
      current.screenPermission = refresh()
    }
    let request: ActionRequest
    switch Authorizer.evaluate(invocation, snapshot: current) {
    case .failure(let error):
      return finish(invocation, request: nil, outcome: .failure(error), started: started)
    case .success(let parsed):
      request = parsed
    }

    let entry = Running(
      flag: flag, invocation: invocation, request: request, snapshot: current, home: environment.home)
    var refusal: ActionError? = lock.withLock {
      // `cancel` marks the entry first and the flag just after, so either may hold the reason.
      let cancelled = flag.reason ?? pending[invocation.id].flatMap { $0.flag === flag ? $0.cancelled : nil }
      guard admitting, cancelEpoch == epoch else {
        return Self.stoppedBeforeStart
      }
      if let cancelled {
        return cancelled == .cancelled ? SafeFiles.cancelled : Self.stoppedBeforeStart
      }
      guard running.count < maxConcurrent else {
        return ActionError(.busy, "This Mac is already running \(maxConcurrent) actions. Try again shortly.")
      }
      running[invocation.id] = entry
      return nil
    }
    // Read again once it is listed as running: a change before this is seen here, and one after it
    // finds the action in `policyChanged`.
    var withdrawn = false
    if refusal == nil {
      let now = snapshot().policy
      if !entry.isAllowed(by: now) {
        release(invocation.id, flag)
        withdrawn = !now.paused
        refusal = withdrawn ? SafeFiles.noLongerAllowed : Self.stoppedBeforeStart
      }
    }
    if let refusal {
      return finish(
        invocation, request: request, outcome: .failure(refusal), started: started, admitted: false, withdrawn: withdrawn)
    }
    onEvent(.activeCount(activeCount))
    var outcome = await perform(request, snapshot: current, cancel: flag)
    release(invocation.id, flag)
    // What a read gathered never leaves after Pause or Unlink. A write or command that already
    // finished reports what it did, because it did it.
    if case .success = outcome, flag.isCancelled, request.revealsOnly {
      outcome = .failure(SafeFiles.stoppedError(for: flag))
    }
    onEvent(.activeCount(activeCount))
    if case .success = outcome, LinkCodec.result(id: invocation.id, outcome: outcome).utf8.count > maxFrameBytes - 4096 {
      outcome = .failure(ActionError(.tooLarge, "The result is larger than the link can carry."))
    }
    return finish(invocation, request: request, outcome: outcome, started: started, admitted: true)
  }

  private func release(_ id: String, _ flag: CancellationFlag) {
    lock.withLock {
      if running[id]?.flag === flag { running[id] = nil }
      if running.isEmpty { lock.broadcast() }
    }
  }

  private static let preExecutionRefusals: Set<ErrorCode> = [
    .outsideFolders, .protectedPath, .sandboxUnavailable, .screenLocked, .permissionNeeded,
  ]

  private func finish(
    _ invocation: Invocation, request: ActionRequest?, outcome: ActionOutcome, started: Date, admitted: Bool = false,
    withdrawn: Bool = false
  ) -> ActionOutcome {
    var note: String?
    switch outcome {
    case .failure(let error): note = error.message
    case .success(let value):
      if let code = value["exitCode"]?.intValue {
        note = value["timedOut"]?.boolValue == true ? "timed out" : "exit code \(code)"
      }
    }
    let executed = admitted && !(outcome.errorCode.map(Self.preExecutionRefusals.contains) ?? false)
    let entry = ActivityEntry(
      id: invocation.id, at: started, assistantId: invocation.assistantId, assistantName: invocation.assistantName,
      scheduled: invocation.scheduled, action: invocation.action, detail: request?.summary ?? "",
      outcome: outcome.errorCode?.rawValue ?? "ok", note: note, durationMs: Int(Date().timeIntervalSince(started) * 1000),
      started: executed, withdrawn: withdrawn ? true : nil)
    return record(id: invocation.id, outcome: outcome, entry: entry)
  }

  private func record(id: String, outcome: ActionOutcome, entry: ActivityEntry) -> ActionOutcome {
    try? journal.finish(id: id, outcome: outcome)
    activity.append(entry)
    onEvent(.recorded(entry))
    return outcome
  }

  // MARK: Actions

  private func perform(_ request: ActionRequest, snapshot: LiveSnapshot, cancel: CancellationFlag) async -> ActionOutcome {
    do {
      switch request {
      case .screenshot:
        guard let screenshots else { throw ActionError(.permissionNeeded, "Screenshots are not available.") }
        // Capture cannot be interrupted; the fence after `perform` keeps a paused one from leaving.
        let shot = try await screenshots.capture(maxWidth: 1920)
        return .success([
          "pngBase64": .string(shot.png.base64EncodedString()), "width": .int(shot.width), "height": .int(shot.height),
        ])
      case .run(let command, let cwd, let timeout):
        return try await background { try self.run(command: command, cwd: cwd, timeout: timeout, snapshot: snapshot, cancel: cancel) }
      case .readFile(let path, let offset, let length):
        return try await background {
          let (folder, resolved) = try PathResolver.resolve(path, folders: snapshot.folders, home: self.environment.home)
          return .success(try SafeFiles.readFile(folder: folder, path: resolved, offset: offset, length: length, cancel: cancel))
        }
      case .writeFile(let path, let content, let expected, let createOnly):
        return try await background {
          let (folder, resolved) = try PathResolver.resolve(path, folders: snapshot.folders, home: self.environment.home)
          return .success(
            try SafeFiles.writeFile(
              folder: folder, path: resolved, content: content, expectedSha256: expected, createOnly: createOnly, cancel: cancel))
        }
      case .listDir(let path, let offset, let limit):
        return try await background {
          let (folder, resolved) = try PathResolver.resolve(
            path ?? snapshot.folders.first?.path ?? "", folders: snapshot.folders, home: self.environment.home)
          return .success(try SafeFiles.listDir(folder: folder, path: resolved, offset: offset, limit: limit, cancel: cancel))
        }
      }
    } catch let error as ActionError {
      return .failure(error)
    } catch {
      return .failure(ActionError(.failed, error.localizedDescription))
    }
  }

  private func background(_ work: @escaping @Sendable () throws -> ActionOutcome) async throws -> ActionOutcome {
    try await withCheckedThrowingContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        continuation.resume(with: Result { try work() })
      }
    }
  }

  private func run(command: String, cwd: String?, timeout: Int, snapshot: LiveSnapshot, cancel: CancellationFlag) throws -> ActionOutcome {
    guard let first = snapshot.folders.first else {
      throw ActionError(.outsideFolders, "No folders are shared with assistants on this Mac.")
    }
    let (folder, resolved) = try PathResolver.resolve(cwd ?? first.path, folders: snapshot.folders, home: environment.home)
    try folder.verify()
    // Walk the folder's descriptor to prove the working folder holds no symbolic link, and keep
    // the descriptor it ends on: the command starts in that directory by `fchdir`, not by path.
    let cwdFd: Int32
    if let name = resolved.relative.last {
      let parent = try SafeFiles.openParent(folder, resolved)
      defer { close(parent) }
      cwdFd = try SafeFiles.openDirectory(parent, name, display: resolved.absolute)
    } else {
      cwdFd = dup(folder.fd)
      guard cwdFd >= 0 else { throw ActionError(.failed, "The working folder could not be opened.") }
      _ = fcntl(cwdFd, F_SETFD, FD_CLOEXEC)
    }
    defer { close(cwdFd) }
    let tempDir = environment.tempRoot + "/" + UUID().uuidString
    guard mkdir(tempDir, 0o700) == 0 else {
      throw ActionError(.failed, "The command's temporary folder could not be created.")
    }
    defer { try? FileManager.default.removeItem(atPath: tempDir) }
    let bundle = environment.certificates?.available()
    let policy = SandboxPolicy.build(
      SandboxConfig(
        home: environment.home, grantedFolders: snapshot.folders.map(\.path), tempDir: tempDir,
        appDataDir: environment.appDataDir, developerDir: environment.developerDir, certificateBundle: bundle))
    let output = try runner.run(
      command: command, cwd: resolved.absolute, policy: policy,
      environment: environment.commandEnvironment(tempDir: tempDir, certificateBundle: bundle),
      timeout: TimeInterval(timeout), cancel: cancel, cwdDescriptor: cwdFd,
      policyTemplate: policy.replacingOccurrences(of: tempDir, with: "<command-temp>"))
    if output.cancelled {
      if cancel.reason != .paused {
        return .failure(SafeFiles.stoppedError(for: cancel))
      }
      return .failure(ActionError(.paused, "The command was stopped because assistants were paused or this Mac was unlinked."))
    }
    return .success([
      "exitCode": .int(output.exitCode), "timedOut": .bool(output.timedOut), "stdout": .string(output.stdout),
      "stderr": .string(output.stderr), "stdoutTruncated": .bool(output.stdoutTruncated),
      "stderrTruncated": .bool(output.stderrTruncated), "durationMs": .int(output.durationMs), "cwd": .string(resolved.absolute),
    ])
  }
}
