import AppKit
import AuthenticationServices
import CoreGraphics
import DiskArbitration
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import ImageIO
import Network
import ScreenCaptureKit
import ServiceManagement
import UniformTypeIdentifiers
import UserNotifications
import WildBotsMacCore

/// Screenshots of the main display through ScreenCaptureKit, at most `maxWidth` pixels wide.
struct ScreenCaptureProvider: ScreenshotProvider {
  func capture(maxWidth: Int) async throws -> Screenshot {
    guard !SystemWatcher.screenIsLocked else {
      throw ActionError(.screenLocked, "The Mac's screen is locked.")
    }
    guard CGPreflightScreenCaptureAccess() else {
      throw ActionError(.permissionNeeded, "WildBots needs Screen Recording permission in System Settings > Privacy & Security.")
    }
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    } catch {
      throw ActionError(.permissionNeeded, "macOS refused screen capture: \(error.localizedDescription)")
    }
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
      throw ActionError(.failed, "No display is available to capture.")
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let pixelWidth = Double(filter.contentRect.width) * Double(filter.pointPixelScale)
    let pixelHeight = Double(filter.contentRect.height) * Double(filter.pointPixelScale)
    let width = min(Double(maxWidth), pixelWidth)
    let configuration = SCStreamConfiguration()
    configuration.width = Int(width.rounded())
    configuration.height = Int((width * pixelHeight / max(pixelWidth, 1)).rounded())
    configuration.showsCursor = true
    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    } catch {
      throw ActionError(.failed, "The screenshot failed: \(error.localizedDescription)")
    }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
      throw ActionError(.failed, "The screenshot could not be encoded.")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw ActionError(.failed, "The screenshot could not be encoded.") }
    return Screenshot(png: data as Data, width: image.width, height: image.height)
  }
}

enum ScreenAccess {
  static var current: ScreenPermission {
    if CGPreflightScreenCaptureAccess() { return .granted }
    return UserDefaults.standard.bool(forKey: "screenAccessRequested") ? .denied : .unknown
  }
  static func request() {
    UserDefaults.standard.set(true, forKey: "screenAccessRequested")
    if !CGRequestScreenCaptureAccess(),
      let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
    {
      NSWorkspace.shared.open(url)
    }
  }
}

/// Watches the screen lock, sleep and wake, network and volume changes, and the power source.
@MainActor final class SystemWatcher {
  private var observers: [NSObjectProtocol] = []
  private let monitor = NWPathMonitor()
  private var timer: Timer?
  private var fastPolling = false
  private var started = false
  private var daSession: DASession?
  private var powerSource: CFRunLoopSource?
  private var networkChanges = NetworkChangeDetector()
  private var networkDebounce: Task<Void, Never>?
  var onLockChange: (Bool) -> Void = { _ in }
  var onPowerChange: () -> Void = {}
  var onNetwork: () -> Void = {}
  var onSleep: () -> Void = {}
  var onWake: () -> Void = {}
  var onScreenWake: () -> Void = {}
  var onWillUnmount: (String) -> Void = { _ in }
  var onVolumesChanged: (String?) -> Void = { _ in }
  var onTick: () -> Void = {}

  nonisolated static var screenIsLocked: Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if session["CGSSessionScreenIsLocked"] as? Bool == true { return true }
    if let onConsole = session[kCGSessionOnConsoleKey as String] as? Bool, !onConsole { return true }
    return false
  }

  nonisolated static var onACPower: Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let type = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue()
    else { return true }
    return (type as String) == kIOPMACPowerKey
  }

  private func handlePath(_ signature: NetworkSignature) {
    if !signature.satisfied {
      networkDebounce?.cancel()
      networkDebounce = nil
    }
    guard networkChanges.observe(signature) else { return }
    networkDebounce?.cancel()
    networkDebounce = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 500_000_000)
      guard !Task.isCancelled else { return }
      self?.onNetwork()
    }
  }

  private nonisolated static func signature(from path: NWPath) -> NetworkSignature {
    let primary = path.availableInterfaces.first
    let typeName: String? = primary.map {
      switch $0.type {
      case .wifi: return "wifi"
      case .wiredEthernet: return "wiredEthernet"
      case .cellular: return "cellular"
      case .loopback: return "loopback"
      case .other: return "other"
      @unknown default: return "unknown"
      }
    }
    return NetworkSignature(
      satisfied: path.status == .satisfied,
      interfaceName: primary?.name,
      interfaceType: typeName,
      supportsIPv4: path.supportsIPv4,
      supportsIPv6: path.supportsIPv6,
      gateways: path.gateways.map(\.debugDescription).sorted())
  }

  func start() {
    let distributed = DistributedNotificationCenter.default()
    observers.append(
      distributed.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onLockChange(true) }
      })
    observers.append(
      distributed.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onLockChange(false) }
      })
    let workspace = NSWorkspace.shared.notificationCenter
    observers.append(
      workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onWake() }
      })
    observers.append(
      workspace.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onScreenWake() }
      })
    observers.append(
      workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onLockChange(true) }
      })
    observers.append(
      workspace.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onLockChange(SystemWatcher.screenIsLocked) }
      })
    observers.append(
      workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.onSleep() }
      })
    observers.append(
      workspace.addObserver(forName: NSWorkspace.willUnmountNotification, object: nil, queue: .main) { [weak self] note in
        let path = (note.userInfo?[NSWorkspace.volumeURLUserInfoKey] as? URL)?.path
        MainActor.assumeIsolated {
          if let path { self?.onWillUnmount(path) }
        }
      })
    for name in [NSWorkspace.didMountNotification, NSWorkspace.didUnmountNotification] {
      observers.append(
        workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
          let path = (note.userInfo?[NSWorkspace.volumeURLUserInfoKey] as? URL)?.path
          MainActor.assumeIsolated { self?.onVolumesChanged(path) }
        })
    }
    if let session = DASessionCreate(kCFAllocatorDefault) {
      daSession = session
      DARegisterDiskUnmountApprovalCallback(
        session, nil,
        { disk, context -> Unmanaged<DADissenter>? in
          guard let context else { return nil }
          let watcher = Unmanaged<SystemWatcher>.fromOpaque(context).takeUnretainedValue()
          if let description = DADiskCopyDescription(disk) as? [String: Any],
            let volumeURL = description[kDADiskDescriptionVolumePathKey as String] as? URL
          {
            MainActor.assumeIsolated { watcher.onWillUnmount(volumeURL.path) }
          }
          return nil
        },
        Unmanaged.passUnretained(self).toOpaque())
      DASessionSetDispatchQueue(session, DispatchQueue.main)
    }
    if let source = IOPSNotificationCreateRunLoopSource(
      { context in
        guard let context else { return }
        let watcher = Unmanaged<SystemWatcher>.fromOpaque(context).takeUnretainedValue()
        MainActor.assumeIsolated { watcher.onPowerChange() }
      },
      Unmanaged.passUnretained(self).toOpaque()
    )?.takeRetainedValue() {
      powerSource = source
      CFRunLoopAddSource(CFRunLoopGetMain(), source, .defaultMode)
    }
    monitor.pathUpdateHandler = { [weak self] path in
      let sig = Self.signature(from: path)
      Task { @MainActor in self?.handlePath(sig) }
    }
    monitor.start(queue: .global(qos: .utility))
    started = true
    scheduleTimer()
  }

  /// Uses a 15 s fallback timer while a folder is unavailable (or policy needs a retry), and a
  /// coalesced 60 s fallback timer when idle.
  func setFastPolling(_ fast: Bool) {
    guard fast != fastPolling else { return }
    fastPolling = fast
    if started { scheduleTimer() }
  }

  private func scheduleTimer() {
    timer?.invalidate()
    let interval: TimeInterval = fastPolling ? 15 : 60
    let scheduled = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.onTick() }
    }
    scheduled.tolerance = fastPolling ? 3 : 30
    timer = scheduled
  }
}

/// Holds a PreventUserIdleSystemSleep assertion while it should, and releases it otherwise.
@MainActor final class AwakeKeeper {
  private var assertion: IOPMAssertionID = 0
  private(set) var holding = false

  func update(shouldHold: Bool) {
    if shouldHold, !holding {
      let result = IOPMAssertionCreateWithName(
        kIOPMAssertPreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
        "WildBots for Mac keeps this Mac available to your assistants while plugged in" as CFString, &assertion)
      holding = result == kIOReturnSuccess
    } else if !shouldHold, holding {
      IOPMAssertionRelease(assertion)
      holding = false
    }
  }
}

enum Notifier {
  static var available: Bool { Bundle.main.bundleIdentifier != nil }
  private static let unattendedBatcher = UnattendedNotificationBatcher()

  static func requestPermission() {
    guard available else { return }
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
  }

  static func unattended(_ entry: ActivityEntry) {
    guard available else { return }
    let summary = "\(ActivityText.verb(entry.action)) \(entry.detail)" + (entry.outcome == "ok" ? "" : " (\(entry.outcome))")
    let notice = unattendedBatcher.record(
      assistantId: entry.assistantId, assistantName: entry.assistantName, summary: summary, at: entry.at)
    let content = UNMutableNotificationContent()
    content.title = notice.title
    content.body = notice.body
    content.threadIdentifier = notice.threadIdentifier
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: notice.identifier, content: content, trigger: nil))
  }

  static func unlinked(_ reason: String) {
    guard available else { return }
    let content = UNMutableNotificationContent()
    content.title = "WildBots for Mac"
    content.body = reason
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "unlinked", content: content, trigger: nil))
  }
}

enum LoginItem {
  static var enabled: Bool { SMAppService.mainApp.status == .enabled }
  static func set(_ on: Bool) throws {
    if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
  }
}

enum MacInfo {
  static var model: String? {
    var size = 0
    sysctlbyname("hw.model", nil, &size, nil, 0)
    guard size > 0 else { return nil }
    var buffer = [UInt8](repeating: 0, count: size)
    sysctlbyname("hw.model", &buffer, &size, nil, 0)
    return String(decoding: buffer.prefix { $0 != 0 }, as: UTF8.self)
  }
  static var osVersion: String {
    let version = ProcessInfo.processInfo.operatingSystemVersion
    return "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
  }
  static var appVersion: String {
    Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
  }
  static var name: String { Host.current().localizedName ?? "Mac" }
}

/// The system sign-in browser, as on iOS: an ephemeral session with callback scheme `agentinterface`.
@MainActor final class SignInBrowser: NSObject, ASWebAuthenticationPresentationContextProviding {
  private var session: ASWebAuthenticationSession?

  func authorize(url: URL) async throws -> URL {
    defer { session = nil }
    return try await withCheckedThrowingContinuation { continuation in
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "agentinterface") { @Sendable url, error in
        if let url {
          continuation.resume(returning: url)
        } else {
          continuation.resume(throwing: error ?? HouseholdError(message: "Sign-in was cancelled.", status: 0))
        }
      }
      session.presentationContextProvider = self
      session.prefersEphemeralWebBrowserSession = true
      self.session = session
      if !session.start() {
        continuation.resume(throwing: HouseholdError(message: "Could not open the system sign-in browser.", status: 0))
      }
    }
  }

  nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { NSApp.keyWindow ?? NSApp.windows.first { $0.isVisible } ?? ASPresentationAnchor() }
  }
}
