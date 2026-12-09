import Foundation
import Observation

/// Phase of a ticketed WebView connection (`ComputerView` and `TerminalView`).
enum ConnectionRetryPhase: Equatable, Sendable {
  case opening
  case connected
  case reconnecting
  case waitingRetry(attempt: Int, delay: Duration)
  case ended
  case failed(String)

  var isConnected: Bool { self == .connected }
  var isEnded: Bool { self == .ended }
  var isWaitingRetry: Bool {
    if case .waitingRetry = self { return true }
    return false
  }
  var failedReason: String? {
    if case .failed(let reason) = self { return reason }
    return nil
  }
}

/// Inputs to `ConnectionRetryMachine.transition`.
enum ConnectionRetryEvent: Equatable, Sendable {
  case beginAttach(fresh: Bool)
  case connected
  case disconnected(String)
  case failed(String)
  case deadline(String)
  case fatalFailure(String)
  case ended
}

/// Result of one pure state-machine step.
struct ConnectionRetryTransition: Equatable, Sendable {
  var phase: ConnectionRetryPhase
  var attempt: Int
  var scheduleRetry: Duration?
  var cancelPendingTasks: Bool
  var ignored: Bool
}

/// Shared reconnect and backoff state machine for `ComputerView` and `TerminalView`.
/// Keeps one cancellable `retryTask` and one `deadlineTask`, and ignores overlapping
/// `.disconnected` / `.failed` / `.deadline` events once already in `.waitingRetry`, `.ended`,
/// or `.failed`.
@MainActor @Observable final class ConnectionRetryMachine {
  private(set) var phase: ConnectionRetryPhase = .opening
  private(set) var attempt = 0
  private(set) var epoch = 0
  @ObservationIgnored private(set) var retryTask: Task<Void, Never>?
  @ObservationIgnored private(set) var deadlineTask: Task<Void, Never>?

  static func transition(
    _ state: ConnectionRetryPhase,
    attempt: Int,
    event: ConnectionRetryEvent,
    failedSuffix: String,
    retryDelay: (Int) -> Duration? = DesktopLink.retryDelay
  ) -> ConnectionRetryTransition {
    switch event {
    case .beginAttach(let fresh):
      let nextAttempt = fresh ? 0 : attempt
      return ConnectionRetryTransition(
        phase: nextAttempt == 0 ? .opening : .reconnecting,
        attempt: nextAttempt,
        scheduleRetry: nil,
        cancelPendingTasks: true,
        ignored: false
      )

    case .connected:
      return ConnectionRetryTransition(
        phase: .connected,
        attempt: 0,
        scheduleRetry: nil,
        cancelPendingTasks: true,
        ignored: false
      )

    case .ended:
      return ConnectionRetryTransition(
        phase: .ended,
        attempt: attempt,
        scheduleRetry: nil,
        cancelPendingTasks: true,
        ignored: false
      )

    case .fatalFailure(let reason):
      return ConnectionRetryTransition(
        phase: .failed(reason),
        attempt: attempt,
        scheduleRetry: nil,
        cancelPendingTasks: true,
        ignored: false
      )

    case .disconnected(let reason), .failed(let reason), .deadline(let reason):
      switch state {
      case .waitingRetry, .ended, .failed:
        return ConnectionRetryTransition(
          phase: state,
          attempt: attempt,
          scheduleRetry: nil,
          cancelPendingTasks: false,
          ignored: true
        )
      case .opening, .connected, .reconnecting:
        guard let delay = retryDelay(attempt) else {
          let message = failedSuffix.isEmpty ? reason : "\(reason) \(failedSuffix)"
          return ConnectionRetryTransition(
            phase: .failed(message),
            attempt: attempt,
            scheduleRetry: nil,
            cancelPendingTasks: true,
            ignored: false
          )
        }
        return ConnectionRetryTransition(
          phase: .waitingRetry(attempt: attempt + 1, delay: delay),
          attempt: attempt + 1,
          scheduleRetry: delay,
          cancelPendingTasks: true,
          ignored: false
        )
      }
    }
  }

  /// Starts an attach attempt, cancelling any pending retry or deadline task and bumping `epoch`.
  @discardableResult
  func beginAttach(fresh: Bool) -> Int {
    epoch += 1
    let result = Self.transition(phase, attempt: attempt, event: .beginAttach(fresh: fresh), failedSuffix: "")
    apply(result)
    return epoch
  }

  func markConnected() {
    let result = Self.transition(phase, attempt: attempt, event: .connected, failedSuffix: "")
    apply(result)
  }

  func markEnded() {
    epoch += 1
    let result = Self.transition(phase, attempt: attempt, event: .ended, failedSuffix: "")
    apply(result)
  }

  func markFatalFailure(_ reason: String) {
    let result = Self.transition(phase, attempt: attempt, event: .fatalFailure(reason), failedSuffix: "")
    apply(result)
  }

  /// Schedules a ticket connect deadline for `expectedEpoch`.
  func armDeadline(
    wait: Duration,
    epoch expectedEpoch: Int,
    reason: String,
    failedSuffix: String,
    onRetry: @escaping @MainActor () async -> Void
  ) {
    deadlineTask?.cancel()
    deadlineTask = Task { [weak self] in
      // Timer: waits out the ticket's 30-second life before checking it connected.
      try? await Task.sleep(for: wait)
      guard !Task.isCancelled, let self, self.epoch == expectedEpoch else { return }
      self.deadlineTask = nil
      self.handleDrop(.deadline(reason), epoch: expectedEpoch, failedSuffix: failedSuffix, onRetry: onRetry)
    }
  }

  func handleDrop(
    _ event: ConnectionRetryEvent,
    epoch expectedEpoch: Int,
    failedSuffix: String,
    onRetry: @escaping @MainActor () async -> Void
  ) {
    guard epoch == expectedEpoch else { return }
    let result = Self.transition(phase, attempt: attempt, event: event, failedSuffix: failedSuffix)
    guard !result.ignored else { return }
    apply(result)
    if let delay = result.scheduleRetry {
      retryTask = Task { [weak self] in
        // Timer: the reconnect backoff.
        try? await Task.sleep(for: delay)
        guard !Task.isCancelled, let self, self.epoch == expectedEpoch else { return }
        self.retryTask = nil
        await onRetry()
      }
    }
  }

  /// Cancels any pending retry or deadline task and bumps `epoch`.
  func cancel(resetPhase: Bool = false) {
    epoch += 1
    retryTask?.cancel()
    retryTask = nil
    deadlineTask?.cancel()
    deadlineTask = nil
    if resetPhase {
      phase = .opening
      attempt = 0
    }
  }

  private func apply(_ result: ConnectionRetryTransition) {
    if result.cancelPendingTasks {
      retryTask?.cancel()
      retryTask = nil
      deadlineTask?.cancel()
      deadlineTask = nil
    }
    phase = result.phase
    attempt = result.attempt
  }
}
