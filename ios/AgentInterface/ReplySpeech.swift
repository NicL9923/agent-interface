import AVFoundation
import MediaPlayer
import SwiftUI

/// Reads one assistant reply aloud at a time for the whole transcript, as the web's `useReplySpeech`
/// does, with the app server's configured voice. Replies over 12,000 characters are refused instead
/// of being cut short. The audio is released when another reply starts, when recording starts and
/// when the chat closes. It keeps playing with the phone locked or another app open, and the Lock
/// Screen and Control Center show it with pause, play and stop.
@MainActor @Observable final class SpeechController: NSObject, AVAudioPlayerDelegate {
  static let maxSpokenText = 12_000
  static let maxVoiceBytes = 64 * 1024 * 1024
  /// Preparing is the request and download, ready is audio that has not started or has finished and
  /// can play again, speaking is playing.
  enum Phase: Equatable { case preparing, ready, speaking, paused }
  struct Current: Equatable { var id: String; var phase: Phase }
  struct Failure: Equatable { var id: String; var text: String }
  private(set) var current: Current?
  /// Why a reply could not be spoken. It stays until the next try on any reply.
  private(set) var failure: Failure?
  @ObservationIgnored var api: APIClient?
  @ObservationIgnored var botId = ""
  /// The assistant's name for the Lock Screen's Now Playing.
  @ObservationIgnored var botName = ""
  @ObservationIgnored private var player: AVAudioPlayer?
  @ObservationIgnored private var request: Task<Void, Never>?
  /// Bumped by every new action, so a late result from an earlier one is ignored.
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var sessionActive = false
  @ObservationIgnored private let playbackOwner = UUID()
  /// The Lock Screen's handlers while this controller holds audio, removed with it.
  @ObservationIgnored private var remoteTargets: [(MPRemoteCommand, Any)] = []
  /// Audio session observers registered while playback is active, removed with Now Playing.
  @ObservationIgnored private var audioObservers: [NSObjectProtocol] = []
  /// True only when an audio interruption paused playback, so `.shouldResume` does not override a manual pause.
  @ObservationIgnored private var pausedByInterruption = false

  static let speeds: [Float] = [0.75, 1, 1.25, 1.5, 2]
  private(set) var speed: Float = 1
  var duration: TimeInterval { player?.duration ?? 0 }
  private(set) var pausedPosition: TimeInterval = 0
  var position: TimeInterval { current?.phase == .paused ? pausedPosition : player?.currentTime ?? 0 }
  func actionTitle(for id: String) -> String {
    switch current?.id == id ? current?.phase : nil {
    case .preparing?: "Cancel spoken reply"
    case .speaking?: "Pause speaking"
    case .paused?: "Resume speaking"
    case .ready?: "Play audio"
    case nil: "Listen to reply"
    }
  }
  func seek(to seconds: TimeInterval) {
    guard let player, seconds.isFinite, current?.phase == .paused || current?.phase == .speaking else { return }
    player.currentTime = min(max(0, seconds), max(0, player.duration - 0.01))
    pausedPosition = player.currentTime
    refreshPlayback()
  }
  func setSpeed(_ value: Float) {
    guard Self.speeds.contains(value), let player else { return }
    speed = value
    player.rate = value
    refreshPlayback()
  }
  private func refreshPlayback() {
    guard let player else { return }
    let info = MPNowPlayingInfoCenter.default()
    info.nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] = current?.phase == .speaking ? speed : 0
    info.nowPlayingInfo?[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player.currentTime
  }
  func toggle(_ reply: Message) {
    guard MicrophoneOwnership.shared.owner == nil else { return }
    if let current, current.id == reply.id {
      switch current.phase {
      case .ready, .paused: play(reply.id, fromStart: current.phase == .ready)
      case .speaking: pause()
      case .preparing: cancel()
      }
      return
    }
    speak(reply)
  }
  func cancel() {
    if MicrophoneOwnership.shared.playbackOwner == playbackOwner {
      MicrophoneOwnership.shared.playbackOwner = nil
      MicrophoneOwnership.shared.stopPlayback = nil
    }
    generation += 1
    request?.cancel()
    request = nil
    releaseAudio()
    current = nil
  }
  func reset() {
    cancel()
    failure = nil
  }

  private func speak(_ reply: Message) {
    guard MicrophoneOwnership.shared.owner == nil, let api else { return }
    claimPlayback()
    guard reply.text.utf16.count <= Self.maxSpokenText else {
      failure = Failure(id: reply.id, text: "This reply is too long to read aloud. Ask for a shorter summary.")
      return
    }
    generation += 1
    let run = generation
    let botId = botId
    request?.cancel()
    releaseAudio()
    failure = nil
    current = Current(id: reply.id, phase: .preparing)
    request = Task {
      defer { if generation == run { request = nil } }
      do {
        let playback: VoicePlayback = try await api.write(
          "/bots/\(APIClient.component(botId))/voice/speak", ["messageId": reply.id])
        guard generation == run else { return }
        guard playback.url.range(of: #"^/api/voice/audio/[0-9a-f-]{36}$"#, options: .regularExpression) != nil else {
          throw APIError(message: "The app returned an invalid audio link.", status: 0)
        }
        let data: Data
        do { data = try await api.file(playback.url) } catch let problem as APIError where problem.code != "CONNECTION_UNAVAILABLE" {
          throw APIError(message: "This audio reply expired. Select Listen to reply to prepare it again.", status: problem.status)
        }
        guard generation == run else { return }
        guard !data.isEmpty, data.count <= Self.maxVoiceBytes else {
          throw APIError(message: "The spoken reply could not be loaded.", status: 0)
        }
        guard let value = try? AVAudioPlayer(data: data, fileTypeHint: Self.fileType(playback.mime)) else {
          current = nil
          failure = Failure(id: reply.id, text: "This device could not play the spoken reply.")
          return
        }
        value.enableRate = true
        value.delegate = self
        player = value
        play(reply.id, fromStart: true)
      } catch {
        if generation == run, !(error is CancellationError) {
          current = nil
          failure = Failure(id: reply.id, text: (error as? LocalizedError)?.errorDescription ?? "The reply could not be spoken.")
        }
      }
    }
  }
  /// Plays the prepared audio from the start, or, after a pause from the Lock Screen, from there.
  private func play(_ id: String, fromStart: Bool) {
    guard MicrophoneOwnership.shared.owner == nil, let player else { return }
    claimPlayback()
    pausedByInterruption = false
    failure = nil
    current = Current(id: id, phase: .preparing)
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, mode: .spokenAudio)
    try? session.setActive(true)
    sessionActive = true
    if fromStart { player.currentTime = 0 }
    player.rate = speed
    if player.play() {
      current = Current(id: id, phase: .speaking)
      showNowPlaying(player)
    } else {
      current = Current(id: id, phase: .ready)
      failure = Failure(id: id, text: "Audio could not start. Select Play audio to try again.")
    }
  }
  nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    let finished = SentPlayer(player)
    Task { @MainActor in
      guard self.player === finished.value, let current = self.current, current.phase == .speaking else { return }
      // The prepared audio stays, so Play audio replays it without another request.
      self.current = Current(id: current.id, phase: .ready)
      self.deactivateSession()
      self.hideNowPlaying()
    }
  }
  nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    let failed = SentPlayer(player)
    Task { @MainActor in
      guard self.player === failed.value, let id = self.current?.id else { return }
      self.releaseAudio()
      self.current = nil
      self.failure = Failure(id: id, text: "This device could not play the spoken reply.")
    }
  }
  private func releaseAudio() {
    pausedByInterruption = false
    player?.delegate = nil
    player?.stop()
    player = nil
    deactivateSession()
    hideNowPlaying()
  }
  /// The chat and Lock Screen resume this exact player and position.
  private func pause() {
    pausedByInterruption = false
    guard let player, let current, current.phase == .speaking else { return }
    player.pause()
    pausedPosition = player.currentTime
    self.current = Current(id: current.id, phase: .paused)
    MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyPlaybackRate] = 0.0
    MPNowPlayingInfoCenter.default().nowPlayingInfo?[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player.currentTime
    MPNowPlayingInfoCenter.default().playbackState = .paused
  }
  private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt) {
    guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
    switch type {
    case .began:
      if current?.phase == .speaking {
        pause()
        pausedByInterruption = true
      }
    case .ended:
      let resume = pausedByInterruption
      pausedByInterruption = false
      let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
      if resume, options.contains(.shouldResume), let id = current?.id, current?.phase == .paused {
        play(id, fromStart: false)
      }
    @unknown default:
      break
    }
  }
  private func handleRouteChange(reasonRaw: UInt?) {
    guard let reasonRaw, let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw),
      reason == .oldDeviceUnavailable else { return }
    pause()
  }
  private func showNowPlaying(_ player: AVAudioPlayer) {
    MPNowPlayingInfoCenter.default().nowPlayingInfo = [
      MPMediaItemPropertyTitle: botName.isEmpty ? "Assistant reply" : "Reply from \(botName)",
      MPMediaItemPropertyArtist: "WildBots",
      MPMediaItemPropertyPlaybackDuration: player.duration,
      MPNowPlayingInfoPropertyElapsedPlaybackTime: player.currentTime,
      MPNowPlayingInfoPropertyPlaybackRate: speed,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
    ]
    MPNowPlayingInfoCenter.default().playbackState = .playing
    guard remoteTargets.isEmpty else { return }
    let center = MPRemoteCommandCenter.shared()
    // iOS does not promise which thread calls these, so each hops to the main actor. A command that
    // arrives after the audio was released finds no player and does nothing.
    let run = generation
    func handle(_ command: MPRemoteCommand, _ action: @escaping @MainActor @Sendable (SpeechController) -> Void) {
      let target = command.addTarget { @Sendable [weak self] _ in
        Task { @MainActor in
          guard let self, self.generation == run, self.player != nil else { return }
          action(self)
        }
        return .success
      }
      command.isEnabled = true
      remoteTargets.append((command, target))
    }
    let seek = center.changePlaybackPositionCommand
    let seekTarget = seek.addTarget { @Sendable [weak self] event in
      guard let seconds = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime else { return .commandFailed }
      Task { @MainActor in if let self, self.generation == run { self.seek(to: seconds) } }
      return .success
    }
    seek.isEnabled = true
    remoteTargets.append((seek, seekTarget))
    let rate = center.changePlaybackRateCommand
    rate.supportedPlaybackRates = Self.speeds.map { NSNumber(value: $0) }
    let rateTarget = rate.addTarget { @Sendable [weak self] event in
      guard let value = (event as? MPChangePlaybackRateCommandEvent)?.playbackRate else { return .commandFailed }
      Task { @MainActor in if let self, self.generation == run { self.setSpeed(value) } }
      return .success
    }
    rate.isEnabled = true
    remoteTargets.append((rate, rateTarget))
    handle(center.pauseCommand) { $0.pause() }
    handle(center.playCommand) { speech in speech.current.map { speech.play($0.id, fromStart: false) } }
    handle(center.togglePlayPauseCommand) { speech in
      if speech.current?.phase == .speaking { speech.pause() } else { speech.current.map { speech.play($0.id, fromStart: false) } }
    }
    handle(center.stopCommand) { $0.cancel() }
    let notifications = NotificationCenter.default
    audioObservers.append(notifications.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      let typeRaw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      let optionsRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      MainActor.assumeIsolated { self?.handleInterruption(typeRaw: typeRaw, optionsRaw: optionsRaw) }
    })
    audioObservers.append(notifications.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
      let reasonRaw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
      MainActor.assumeIsolated { self?.handleRouteChange(reasonRaw: reasonRaw) }
    })
  }
  private func hideNowPlaying() {
    for (command, target) in remoteTargets { command.removeTarget(target) }
    remoteTargets = []
    for observer in audioObservers { NotificationCenter.default.removeObserver(observer) }
    audioObservers = []
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    MPNowPlayingInfoCenter.default().playbackState = .stopped
  }
  private func claimPlayback() {
    let audio = MicrophoneOwnership.shared
    if audio.playbackOwner != playbackOwner { audio.stopPlayback?() }
    audio.playbackOwner = playbackOwner
    audio.stopPlayback = { [weak self] in self?.cancel() }
  }
  private func deactivateSession() {
    guard sessionActive else { return }
    sessionActive = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
  private static func fileType(_ mime: String) -> String? {
    switch mime {
    case "audio/mpeg", "audio/mp3": return AVFileType.mp3.rawValue
    case "audio/wav", "audio/wave", "audio/x-wav": return AVFileType.wav.rawValue
    case "audio/mp4", "audio/m4a", "audio/x-m4a": return AVFileType.m4a.rawValue
    case "audio/aac": return "public.aac-audio"
    default: return nil
    }
  }
}
/// A delegate callback's player, taken to the main actor only to compare its identity there.
private struct SentPlayer: @unchecked Sendable {
  let value: AVAudioPlayer
  init(_ value: AVAudioPlayer) { self.value = value }
}

/// The line under a message: its time or delivery status, and its actions. A person's own message
/// is on the right with its bubble, a reply on the left. A reply made of several parts shows the time
/// once, under the last, while each part keeps its own actions.
struct MessageMetaRow: View {
  var message: Message
  var own: Bool
  /// Omitted for the parts of a reply before the last.
  var when: String?
  var delivery: SentEcho.Status?
  var actions: Bool
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(SpeechController.self) private var speech: SpeechController?
  @Environment(SavedRepliesController.self) private var savedReplies: SavedRepliesController?
  @Environment(RegenerateController.self) private var regenerate: RegenerateController?
  @Environment(\.transcriptConnected) private var connected
  @Environment(\.transcriptHasSession) private var hasSession
  @State private var copied = false
  /// Counts taps on Save, so each plays one selection tick whatever the server answers.
  @State private var bookmarkTaps = 0
  /// The action glyphs grow with Dynamic Type, capped so a row of them still fits beside the time.
  @ScaledMetric(relativeTo: .footnote) private var iconSize = 15.0
  private var glyph: Font { .system(size: min(iconSize, 22)) }
  private var reply: Bool { message.role == "assistant" }
  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 0) {
        if own { Spacer(minLength: 0) }
        if own { actionButtons }
        stamp
        if !own { actionButtons }
        if !own { Spacer(minLength: 0) }
      }.foregroundStyle(Palette.messageMetadata).font(.caption2).frame(minHeight: actions ? 44 : 20)
        .sensoryFeedback(.selection, trigger: copied) { _, now in now }
        .sensoryFeedback(.selection, trigger: bookmarkTaps)
      if let speech, let current = speech.current, current.id == message.id,
        current.phase == .speaking || current.phase == .paused {
        SpokenReplyControls(speech: speech)
      }
      if let speech, let failure = speech.failure, failure.id == message.id {
        Text(failure.text).font(.caption).foregroundStyle(Palette.danger)
          .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading).accessibilityIdentifier("speechError")
      }
    }
  }
  @ViewBuilder private var stamp: some View {
    if let delivery {
      Text(delivery == .sending ? "Sending…" : "Not confirmed yet")
    } else if let when {
      WhenText(value: when).accessibilityIdentifier("messageTime-" + message.id)
    }
  }
  @ViewBuilder private var actionButtons: some View {
    if actions {
      HStack(spacing: 0) {
        button(copied ? "checkmark" : "doc.on.doc", label: copied ? "Copied" : reply ? "Copy reply" : "Copy message", id: "copyMessage", action: copy)
        if own && message.isHumanMessage {
          button("square.and.pencil", label: "Reuse in composer", id: "reuseMessage") {
            store?.reuseMessageInComposer(message)
          }
        }
        if reply, let speech { listen(speech) }
        if reply, let savedReplies { bookmark(savedReplies) }
        if reply, let regenerate, regenerate.targetReplyId == message.id { tryAgain(regenerate) }
      }
    }
  }
  private func bookmark(_ savedReplies: SavedRepliesController) -> some View {
    let saved = savedReplies.isSaved(message.id)
    let busy = savedReplies.busy.contains(message.id)
    let label = busy ? (saved ? "Removing saved reply" : "Saving reply") : saved ? "Remove from saved" : "Save reply"
    return Button {
      bookmarkTaps += 1
      savedReplies.toggle(message, store: store, connected: connected)
    } label: {
      Group {
        if busy { ProgressView().controlSize(.small) }
        else {
          Image(systemName: saved ? "bookmark.fill" : "bookmark")
            .font(glyph)
            .foregroundStyle(saved ? Palette.accent : Palette.messageMetadata)
        }
      }.frame(width: 44, height: 44).contentShape(Rectangle())
    }.buttonStyle(.plain)
      .accessibilityLabel(label)
      .accessibilityValue(saved ? "Saved" : "Not saved")
      .accessibilityIdentifier("toggleSaveReply")
      .disabled(busy || !connected || !hasSession)
  }
  private func tryAgain(_ regenerate: RegenerateController) -> some View {
    Button { regenerate.run(replyId: message.id, store: store, connected: connected) } label: {
      Group {
        if regenerate.busy { ProgressView().controlSize(.small) }
        else { Image(systemName: "arrow.clockwise").font(glyph) }
      }.frame(width: 44, height: 44).contentShape(Rectangle())
    }.buttonStyle(.plain)
      .accessibilityLabel(regenerate.busy ? "Trying again…" : "Try again")
      .accessibilityIdentifier("tryAgainReply")
      .disabled(regenerate.busy || !connected)
  }
  private func listen(_ speech: SpeechController) -> some View {
    let phase = speech.current?.id == message.id ? speech.current?.phase : nil
    let label = speech.actionTitle(for: message.id)
    return Button { speech.toggle(message) } label: {
      Group {
        if phase == .preparing { ProgressView().controlSize(.small) }
        else { Image(systemName: phase == .speaking ? "pause.fill" : phase == .paused ? "play.fill" : "speaker.wave.2").font(glyph) }
      }.frame(width: 44, height: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(label).accessibilityIdentifier("listenToReply")
      // Preparing can be cancelled too, so the button never dead-ends while audio loads.
      .disabled(MicrophoneOwnership.shared.owner != nil || !connected && phase == nil)
  }
  private func button(_ symbol: String, label: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol).font(glyph).frame(width: 44, height: 44).contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityLabel(label).accessibilityIdentifier(id)
  }
  private func copy() {
    UIPasteboard.general.string = message.text
    copied = true
    AccessibilityNotification.Announcement("Copied.").post()
    Task {
      try? await Task.sleep(for: .seconds(2))
      copied = false
    }
  }
}

private struct SpokenReplyControls: View {
  var speech: SpeechController
  var body: some View {
    HStack(spacing: 12) {
      TimelineView(.periodic(from: .now, by: 0.5)) { _ in
        Slider(value: Binding(get: { speech.position }, set: { speech.seek(to: $0) }),
          in: 0...max(speech.duration, 0.01))
          .accessibilityLabel("Playback position")
          .accessibilityValue("\(Int(speech.position)) of \(Int(speech.duration)) seconds")
      }
      Menu {
        Picker("Playback speed", selection: Binding(get: { speech.speed }, set: { speech.setSpeed($0) })) {
          ForEach(SpeechController.speeds, id: \.self) { rate in
            Text(rate.formatted() + "×").tag(rate)
          }
        }
      } label: {
        Text(speech.speed.formatted() + "×").monospacedDigit().frame(minWidth: 44, minHeight: 44)
      }.accessibilityLabel("Playback speed").accessibilityValue(speech.speed.formatted() + "×")
      Button(action: speech.cancel) {
        Image(systemName: "stop.fill").frame(width: 44, height: 44)
      }.accessibilityLabel("Stop speaking")
    }.font(.subheadline).foregroundStyle(Palette.messageMetadata)
  }
}
