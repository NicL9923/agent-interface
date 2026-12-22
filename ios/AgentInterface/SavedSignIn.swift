import Security
import UIKit

// After a restart and until the first unlock, iOS can still start the app, for a Live Activity or a
// push. `UserDefaults` then reads as empty and the Keychain sign-in cannot be read. Neither means
// nobody has signed in here, so nothing may act on it: no connect screen, no new device IDs, no
// sign-out sent to the Watch.

/// What this device can read about its saved sign-in right now.
struct SavedSignInAccess {
  var protectedDataAvailable: @MainActor () -> Bool = { UIApplication.shared.isProtectedDataAvailable }
  var tokenLocked: @MainActor (String) -> Bool = { SecureToken.isLocked(host: $0) }

  /// Whether `host`'s sign-in cannot be judged yet. An empty address proves nothing while locked.
  @MainActor func unreadable(host: String) -> Bool {
    if host.isEmpty { return !protectedDataAvailable() }
    guard let url = try? ConnectionAddress.parse(host) else { return false }
    return tokenLocked(url.absoluteString)
  }
}

extension SecureToken {
  /// The Keychain holds a sign-in it will not give out until the first unlock.
  static func isLocked(host: String) -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: host, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    return SecItemCopyMatching(query as CFDictionary, &item) == errSecInteractionNotAllowed
  }
}

/// The saved server address. It is kept in `UserDefaults` and copied to a file without data
/// protection, which reads even before the first unlock. An address is not a secret. This is the one
/// place that reads or writes it, so the two cannot disagree.
struct ServerAddressStore {
  var defaults: UserDefaults = .standard
  /// Unit tests leave the copy off, so one test's server cannot reach the next.
  var copy: URL? = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil
    ? URL.applicationSupportDirectory.appendingPathComponent("server-address") : nil

  func read() -> String {
    if let saved = defaults.string(forKey: DeviceDefaults.host), !saved.isEmpty { return saved }
    return copy.flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
  }
  func save(_ host: String) {
    defaults.set(host, forKey: DeviceDefaults.host)
    keepCopy(host)
  }
  /// Writes the copy for an install that saved its address before there was one.
  func keepCopy(_ host: String) {
    guard let copy, !host.isEmpty, (try? String(contentsOf: copy, encoding: .utf8)) != host else { return }
    try? FileManager.default.createDirectory(at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? Data(host.utf8).write(to: copy, options: [.atomic, .noFileProtection])
  }
  func clear() {
    defaults.removeObject(forKey: DeviceDefaults.host)
    if let copy { try? FileManager.default.removeItem(at: copy) }
  }
}

/// A stable ID this install names itself by to the server. A saved one reads as missing until the
/// first unlock, so none is written while the device is locked.
@MainActor func installId(
  _ key: String, defaults: UserDefaults = .standard, access: SavedSignInAccess = SavedSignInAccess()
) -> String {
  if let value = defaults.string(forKey: key) { return value }
  let value = UUID().uuidString.lowercased()
  if access.protectedDataAvailable() { defaults.set(value, forKey: key) }
  return value
}
