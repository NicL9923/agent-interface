import Foundation

/// The parts of a network path that matter for whether an existing WebSocket can stay up.
public struct NetworkSignature: Equatable, Sendable {
  public var satisfied: Bool
  public var interfaceName: String?
  public var interfaceType: String?
  public var supportsIPv4: Bool
  public var supportsIPv6: Bool
  public var gateways: [String]

  public init(
    satisfied: Bool, interfaceName: String? = nil, interfaceType: String? = nil, supportsIPv4: Bool = false,
    supportsIPv6: Bool = false, gateways: [String] = []
  ) {
    self.satisfied = satisfied
    self.interfaceName = interfaceName
    self.interfaceType = interfaceType
    self.supportsIPv4 = supportsIPv4
    self.supportsIPv6 = supportsIPv6
    self.gateways = gateways
  }
}

/// Tracks path updates and decides when the link should reconnect.
public struct NetworkChangeDetector: Sendable {
  private var last: NetworkSignature?

  public init() {}

  /// Records `signature` and returns true only when the network became usable after being
  /// unavailable, or changed meaningfully between two usable paths.
  public mutating func observe(_ signature: NetworkSignature) -> Bool {
    guard let previous = last else {
      last = signature
      return false
    }
    last = signature
    guard signature.satisfied else { return false }
    if !previous.satisfied { return true }
    return previous != signature
  }
}
