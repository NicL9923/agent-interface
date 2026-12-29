import AVFoundation
import Speech
import SwiftUI

enum VoiceState: Equatable {
  case idle, requesting, recording, transcribing
  /// The web's status line for each state.
  var label: String {
    switch self {
    case .idle: return ""
    case .requesting: return "Waiting for microphone permission…"
    case .recording: return "Recording"
    case .transcribing: return "Transcribing…"
    }
  }
}

/// The web's VoiceControls: a recording is transcribed as soon as it stops and its text joins the
/// draft. Replies are read aloud by `SpeechController`, from each reply's own action row.
@MainActor @Observable final class MicrophoneOwnership {
  static let shared = MicrophoneOwnership()
  var owner: UUID?
  @ObservationIgnored var playbackOwner: UUID?
  @ObservationIgnored var stopPlayback: (() -> Void)?
}

/// The chat a recording began in: the assistant, and where that chat keeps a recording for later.
struct VoiceOrigin: Equatable, Sendable {
  var botId: String
  var recordingURL: URL
  /// Whether `other` is another chat's recording file for the same sign-in. Each sign-in keeps its chats'
  /// recordings beside its offline library, as `<library>.<chat>.m4a`, so the files share all but the chat.
  func sameSignIn(_ other: URL?) -> Bool {
    guard let other else { return false }
    return recordingURL.deletingPathExtension().deletingPathExtension() == other.deletingPathExtension().deletingPathExtension()
  }
}

/// A recording kept for one chat while the person moved to another, so that chat can point back to it.
/// One at a time, like the microphone: the latest kept recording is the one worth pointing to.
@MainActor @Observable final class VoiceKeptElsewhere {
  static let shared = VoiceKeptElsewhere()
  private(set) var origin: VoiceOrigin?
  func note(_ origin: VoiceOrigin) { if self.origin != origin { self.origin = origin } }
  /// The chat it was kept for has picked it up, transcribed it, or discarded it.
  func clear(_ url: URL?) { if let url, origin?.recordingURL == url { origin = nil } }
  func dismiss() { origin = nil }
  /// The reminder another chat shows: only while a different assistant's recording is kept for this same sign-in,
  /// which `urlFor` confirms by naming the same file for that assistant.
  static func reminder(_ origin: VoiceOrigin?, currentBotId: String, urlFor: (String) -> URL?) -> VoiceOrigin? {
    guard let origin, origin.botId != currentBotId, urlFor(origin.botId) == origin.recordingURL else { return nil }
    return origin
  }
}

@MainActor @Observable final class VoiceController: NSObject, AVAudioRecorderDelegate {
  static let maxRecordingSeconds = 120
  static let maxVoiceBytes = SpeechController.maxVoiceBytes
  #if DEBUG
    /// UI tests record a fixed clip instead of using the microphone.
    static var fixtureRecording = false
  #endif
  private(set) var state = VoiceState.idle
  var error = ""
  var notice = ""
  /// A recording kept after its transcription failed, for Retry transcription. Change it with
  /// `keep(_:wait:)`, which also keeps the copy on disk.
  private(set) var recording: Data?
  @ObservationIgnored private(set) var recordingURL: URL?
  /// Disk work for kept recordings, one at a time and in order, off the main actor. A read waits
  /// for the writes queued before it, so it never sees an older copy.
  nonisolated private static let disk = DispatchQueue(label: "voice.recording.disk", qos: .userInitiated)

  /// Sets the kept recording and its copy on disk. `wait` finishes the disk work before returning:
  /// for a recording kept as the app leaves the foreground, which must land before iOS suspends it,
  /// and for a discard, which the person expects gone at once. Otherwise the write runs behind.
  private func keep(_ data: Data?, wait: Bool = false) {
    recording = data
    guard let url = recordingURL else { return }
    let work: @Sendable () -> Void = { Self.persist(data, at: url) }
    if wait { Self.disk.sync(execute: work) } else { Self.disk.async(execute: work) }
  }
  nonisolated private static func persist(_ data: Data?, at url: URL) {
    guard let data else { try? FileManager.default.removeItem(at: url); return }
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    var directory = url.deletingLastPathComponent()
    var values = URLResourceValues(); values.isExcludedFromBackup = true
    try? directory.setResourceValues(values)
    try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }
  nonisolated private static func read(_ url: URL, limit: Int) -> Data? {
    guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= limit else { return nil }
    return (try? Data(contentsOf: url)).flatMap { $0.count <= limit ? $0 : nil }
  }

  /// Picks up the recording kept for this chat. The read stays synchronous, behind any write still
  /// queued, because the composer decides what to show from it as the chat opens.
  func restoreRecording(from url: URL?) {
    // A capture still running belongs to the chat it began in; it is set aside before this controller moves on.
    if url != recordingURL, state == .recording || state == .requesting { cancel() }
    if let parked {
      self.parked = nil
      settle(parked, next: url)
    }
    guard url != recordingURL else { return }
    let moved = recordingURL != nil
    recordingURL = url
    VoiceKeptElsewhere.shared.clear(url)
    // The last chat's status lines stay with it.
    if moved && state == .idle { error = ""; notice = "" }
    let limit = Self.maxVoiceBytes
    let next = url.flatMap { path in Self.disk.sync { Self.read(path, limit: limit) } }
    if recording != next {
      // What is on disk is already right, except an unreadable or oversized copy, which goes.
      if next == nil { keep(nil) } else { recording = next }
    }
    if recording != nil { notice = "Recording kept. Transcribe it when you're ready, or discard it." }
  }
  private(set) var elapsed = 0
  @ObservationIgnored var api: APIClient?
  @ObservationIgnored var serverAvailable: () -> Bool = { true }
  @ObservationIgnored private var startedOffline = false
  @ObservationIgnored var botId = ""
  @ObservationIgnored var onTranscript: (String) -> Void = { _ in }
  /// On-device speech-to-text, tried before the app server. Nil sends every recording to the server.
  @ObservationIgnored var localTranscriber: LocalTranscriber? = .system
  /// Optional post-transcription polish hook for tests. Production builds polish on-device
  /// `SpeechAnalyzer` transcripts inside `LocalTranscriber.system` via `OnDeviceIntelligence.polishTranscript`.
  @ObservationIgnored var polishLocalTranscript: @Sendable (String) async -> String = { $0 }
  @ObservationIgnored private var recorder: AVAudioRecorder?
  @ObservationIgnored private var file: URL?
  @ObservationIgnored private var timer: Task<Void, Never>?
  @ObservationIgnored private var request: Task<Void, Never>?
  /// Bumped by every new action, so a late result from an earlier one is ignored.
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var discarded = false
  @ObservationIgnored private var sessionActive = false
  @ObservationIgnored private let microphoneOwner = UUID()
  /// The chat the running capture began in, so it is kept there, never in a chat opened while it ran.
  @ObservationIgnored private(set) var origin: VoiceOrigin?
  /// A capture stopped as the composer moved on, held until the next chat says whether it is the same sign-in.
  @ObservationIgnored private var parked: (audio: Data, origin: VoiceOrigin)?

  /// Inactivity ends capture, but the captured speech stays available for review.
  /// Unlike Stop, this never starts a network request in the background.
  func preserveRecording() {
    guard state == .recording else {
      if state == .requesting { cancel() }
      return
    }
    #if DEBUG
      if Self.fixtureRecording {
        keepRecording(Data("fixture-recording".utf8))
        return
      }
    #endif
    recorder?.delegate = nil
    recorder?.stop()
    // Synchronous on purpose: this runs as the app leaves the foreground, and the capture must be
    // read and kept before iOS suspends the app.
    let audio = file.flatMap { try? Data(contentsOf: $0) }
    keepRecording(audio ?? Data())
  }
  private func keepRecording(_ audio: Data) {
    releaseRecorder()
    state = .idle
    guard !audio.isEmpty, audio.count <= Self.maxVoiceBytes else {
      error = "The recording could not be kept. Try recording again. Your draft is kept."
      return
    }
    keep(audio, wait: true)
    notice = "Recording kept. Transcribe it when you're ready, or discard it."
    // Another chat opened next points back here until this one picks the recording up.
    if let origin, origin.recordingURL == recordingURL { VoiceKeptElsewhere.shared.note(origin) }
  }

  /// Stops whatever is happening and keeps the draft as it is. A capture still running is set aside for the chat
  /// it began in, so switching chats never loses what was said: the next chat the composer opens keeps it there
  /// when it is the same sign-in, and drops it for another account, so no one's audio outlives their sign-out.
  func cancel() {
    let setAside = state == .recording ? origin.flatMap { capture($0) } : nil
    discardCapture()
    parked = setAside
  }
  /// The capture so far, read before the recorder is released and its file goes.
  private func capture(_ origin: VoiceOrigin) -> (audio: Data, origin: VoiceOrigin)? {
    var audio: Data?
    #if DEBUG
      if Self.fixtureRecording { audio = Data("fixture-recording".utf8) }
    #endif
    if audio == nil {
      recorder?.delegate = nil
      recorder?.stop()
      // Synchronous, as in `preserveRecording`: the capture file goes when the recorder is released.
      audio = file.flatMap { try? Data(contentsOf: $0) }
    }
    guard let audio, !audio.isEmpty, audio.count <= Self.maxVoiceBytes else { return nil }
    return (audio, origin)
  }
  /// Keeps a set-aside capture in the chat it began in, when `next` belongs to the same sign-in.
  private func settle(_ parked: (audio: Data, origin: VoiceOrigin), next: URL?) {
    guard parked.origin.sameSignIn(next) else { return }
    let audio = parked.audio, url = parked.origin.recordingURL
    Self.disk.sync { Self.persist(audio, at: url) }
    if next == url {
      recording = audio
      notice = "Recording kept. Transcribe it when you're ready, or discard it."
    } else {
      VoiceKeptElsewhere.shared.note(parked.origin)
    }
  }
  /// Cancel voice: stops whatever is happening and drops the capture still running.
  func discardCapture() {
    parked = nil
    generation += 1
    discarded = true
    request?.cancel()
    request = nil
    releaseRecorder()
    state = .idle
  }
  /// Clears everything, for another assistant or account.
  func reset() {
    discardCapture()
    VoiceKeptElsewhere.shared.clear(recordingURL)
    keep(nil)
    error = ""
    notice = ""
  }
  func discardRecording() {
    VoiceKeptElsewhere.shared.clear(recordingURL)
    keep(nil, wait: true)
    error = ""
  }

  func startRecording() async {
    guard state == .idle, MicrophoneOwnership.shared.owner == nil else { return }
    startedOffline = !serverAvailable()
    MicrophoneOwnership.shared.stopPlayback?()
    MicrophoneOwnership.shared.owner = microphoneOwner
    generation += 1
    let run = generation
    discarded = false
    error = ""
    notice = ""
    elapsed = 0
    origin = recordingURL.map { VoiceOrigin(botId: botId, recordingURL: $0) }
    state = .requesting
    #if DEBUG
      if Self.fixtureRecording {
        state = .recording
        startTimer(run)
        return
      }
    #endif
    guard await AVAudioApplication.requestRecordPermission() else {
      if generation == run {
        deactivateSession()
        state = .idle
        error = "Microphone permission was denied. Allow it in iOS Settings, then try again."
      }
      return
    }
    guard generation == run else { return }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
      try session.setActive(true)
      sessionActive = true
      let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
      let value = try AVAudioRecorder(url: url, settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 24_000, AVNumberOfChannelsKey: 1,
        AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
      ])
      value.delegate = self
      guard value.record(forDuration: TimeInterval(Self.maxRecordingSeconds)) else {
        throw APIError(message: "No microphone was found. Connect one, then try again.", status: 0)
      }
      recorder = value
      file = url
      state = .recording
      startTimer(run)
    } catch {
      releaseRecorder()
      state = .idle
      self.error = Self.message(error)
    }
  }
  func stopRecording() {
    guard state == .recording else { return }
    #if DEBUG
      if Self.fixtureRecording {
        timer?.cancel()
        finishRecording(Data("fixture-recording".utf8))
        return
      }
    #endif
    // The recorder's delegate finishes the recording.
    recorder?.stop()
  }
  private func startTimer(_ run: Int) {
    timer?.cancel()
    timer = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled, let self, self.generation == run, self.state == .recording else { return }
        self.elapsed += 1
        if self.elapsed >= Self.maxRecordingSeconds { self.stopRecording() }
      }
    }
  }
  // Recorders and players are not Sendable, so the callbacks carry them in a `Sent` box, which keeps them
  // alive for the comparison: a stale callback can never match a newer object at a reused address.
  nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
    let finished = Sent(recorder)
    Task { @MainActor in
      guard self.recorder === finished.value else { return }
      // Up to 8 MB of audio is read away from the main actor; anything that happened meanwhile,
      // such as Cancel, leaves the recorder changed and this callback stale.
      let file = self.file
      let data = await Task.detached(priority: .userInitiated) { file.flatMap { try? Data(contentsOf: $0) } }.value
      guard self.recorder === finished.value else { return }
      self.releaseRecorder()
      guard !self.discarded, self.state == .recording else { return }
      guard flag else {
        self.keepRecording(data ?? Data())
        if self.recording != nil { self.error = "Recording was interrupted. Your captured audio is kept for transcription." }
        return
      }
      self.finishRecording(data ?? Data())
    }
  }
  nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
    let failed = Sent(recorder)
    Task { @MainActor in
      guard self.recorder === failed.value else { return }
      self.cancel()
      self.error = "The microphone stopped recording. Try recording again. Your draft is kept."
    }
  }
  private func finishRecording(_ data: Data) {
    deactivateSession()
    guard !data.isEmpty else {
      state = .idle
      notice = "No audio was captured. Try recording again."
      return
    }
    guard data.count <= Self.maxVoiceBytes else {
      state = .idle
      error = "This recording reached the 8 MB limit. Try a shorter recording."
      return
    }
    keep(data)
    transcribe(data, allowServer: !startedOffline)
  }
  func transcribe(_ audio: Data, allowServer: Bool = true) {
    // Reachability may change during local recognition. A retry is the only way to opt
    // into a server attempt after starting a recording offline.
    let server = allowServer && serverAvailable() ? api : nil
    #if DEBUG
      // The fixture clip is not audio; tests exercise the server path with it.
      let local = Self.fixtureRecording ? nil : localTranscriber
    #else
      let local = localTranscriber
    #endif
    generation += 1
    let run = generation
    let botId = botId
    let sourceURL = recordingURL
    // The transcript goes to the chat that asked for it, even if the controller moves on meanwhile.
    let deliver = onTranscript
    VoiceKeptElsewhere.shared.clear(sourceURL)
    error = ""
    notice = ""
    state = .transcribing
    request = Task {
      defer {
        if generation == run {
          request = nil
          state = .idle
        }
      }
      do {
        // This device first: nothing leaves it, and it works without a connection. A device or
        // language without an installed model, or an empty result, goes to the app server.
        var text = await local?.transcribe(audio) ?? ""
        guard generation == run else { return }
        if !text.isEmpty {
          text = await polishLocalTranscript(text)
          guard generation == run else { return }
        } else {
          guard let server, serverAvailable() else {
            if recordingURL == sourceURL {
              keep(audio)
              error = "On-device transcription is unavailable. Your recording is kept. Retry when connected."
            }
            return
          }
          text = try await server.transcribe(botId: botId, audio: audio).text
        }
        guard generation == run else { return }
        let stillSameChat = recordingURL == sourceURL
        if stillSameChat {
          keep(nil)
        } else if let sourceURL {
          try? FileManager.default.removeItem(at: sourceURL)
          VoiceKeptElsewhere.shared.clear(sourceURL)
        }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          if stillSameChat { notice = "No speech detected. Try recording again." }
        } else {
          deliver(text)
          if stillSameChat { notice = "Added to your draft. Review it before sending." }
        }
      } catch {
        if generation == run, !(error is CancellationError), recordingURL == sourceURL {
          self.error = "\(Self.message(error)) Your recording is kept here for retry."
        }
      }
    }
  }

  private func releaseRecorder() {
    timer?.cancel()
    timer = nil
    if let recorder {
      recorder.delegate = nil
      if recorder.isRecording { recorder.stop() }
    }
    recorder = nil
    if let file { Self.disk.async { try? FileManager.default.removeItem(at: file) } }
    file = nil
    deactivateSession()
  }
  private func deactivateSession() {
    if MicrophoneOwnership.shared.owner == microphoneOwner { MicrophoneOwnership.shared.owner = nil }
    guard sessionActive else { return }
    sessionActive = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
  private static func message(_ error: Error) -> String {
    (error as? LocalizedError)?.errorDescription ?? "Voice could not be completed. Your draft is kept."
  }
}

/// The record button in the composer's tool row.
struct VoiceButtons: View {
  var voice: VoiceController
  var bot: Bot
  var disabled: Bool
  /// Stops any reply being read aloud before the microphone opens, so it never reaches the recording.
  var beforeRecording: () -> Void = {}
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 20
  var body: some View {
    // One container across both states, so the haptic sees every change of state.
    ZStack {
      if voice.state == .recording {
        Button { voice.stopRecording() } label: {
          HStack(spacing: 6) {
            RecordingDot()
            Image(systemName: "stop.fill")
            Text("\(voice.elapsed)s").monospacedDigit()
          }.frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.accessibilityLabel("Stop recording · \(voice.elapsed) seconds")
          .font(.footnote.weight(.semibold)).foregroundStyle(Palette.danger)
          .dynamicTypeSize(...DynamicTypeSize.accessibility2)
      } else {
        // No glass of its own: it sits inside the composer's glass card.
        Button { beforeRecording(); Task { await voice.startRecording() } } label: {
          Image(systemName: "mic").font(.system(size: min(iconSize, 28)))
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.accessibilityLabel("Record voice")
          .accessibilityHint("Record up to two minutes. Review the transcript before sending.")
          .disabled(disabled || voice.state != .idle || voice.recording != nil)
      }
    }
    .sensoryFeedback(trigger: voice.state) { old, new in
      if new == .recording { return .start }
      if old == .recording { return .stop }
      return nil
    }
  }
}

/// The red dot beside a running recording. It pulses gently, and holds still with Reduce Motion.
struct RecordingDot: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dim = false
  var body: some View {
    Circle().fill(Palette.danger).frame(width: 8, height: 8)
      .opacity(dim && !reduceMotion ? 0.3 : 1)
      .animation(reduceMotion ? nil : .easeInOut(duration: 0.8).repeatForever(autoreverses: true), value: dim)
      .onAppear { dim = true }
      .accessibilityHidden(true)
  }
}

/// The web's voice actions and status below the tool row.
struct VoicePanel: View {
  var voice: VoiceController
  var disabled: Bool
  var bot: Bot? = nil
  var body: some View {
    let busy = voice.state != .idle
    if let bot, !busy { VoiceKeptReminder(currentBotId: bot.id) }
    if busy || voice.recording != nil || !voice.notice.isEmpty || !voice.error.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        if busy, let bot { AvatarView(avatar: bot.avatar ?? AvatarConfig(), size: 24, name: bot.name, forceReducedMotion: true).accessibilityHidden(true) }
        actions(busy: busy)
        if busy || !voice.notice.isEmpty {
          HStack(spacing: 6) {
            if voice.state == .transcribing || voice.state == .requesting {
              ProgressView().controlSize(.small).accessibilityHidden(true)
            }
            Text(busy ? voice.state.label : voice.notice).font(.caption).foregroundStyle(Palette.secondaryText)
          }
        }
        if !voice.error.isEmpty {
          Text(voice.error).font(.caption).foregroundStyle(Palette.danger)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    }
  }
  @ViewBuilder private func actions(busy: Bool) -> some View {
    WrapLayout(spacing: 14, lineSpacing: 4) {
      if busy {
        Button { voice.discardCapture() } label: { target("Cancel voice") }
      }
      if let recording = voice.recording, !busy {
        Button { voice.transcribe(recording) } label: { target(voice.error.isEmpty ? "Transcribe recording" : "Retry transcription") }
          .disabled(disabled)
        Button { voice.discardRecording() } label: { target("Discard recording") }
      }
    }.font(.footnote).frame(minHeight: busy || voice.recording != nil ? 44 : 0)
  }
  /// A text action with the full 44-point touch target, not just the height of its words.
  private func target(_ title: String) -> some View {
    Text(title).frame(minHeight: 44).contentShape(Rectangle())
  }
}

/// A subtle line pointing back to a recording kept in another chat, as the web's indicator for dictation left
/// running in another thread: the recording stays with the chat it began in, and Open goes there to finish it.
struct VoiceKeptReminder: View {
  var currentBotId: String
  @Environment(AppStore.self) private var store: AppStore?
  private var kept: VoiceKeptElsewhere { .shared }
  var body: some View {
    if let store, let origin = VoiceKeptElsewhere.reminder(kept.origin, currentBotId: currentBotId,
      urlFor: { store.voiceRecordingURL(botId: $0) }) {
      let chat = store.knownBot(origin.botId).map { "\($0.name)'s chat" } ?? "another chat"
      HStack(spacing: 10) {
        Image(systemName: "waveform").foregroundStyle(Palette.secondaryText).accessibilityHidden(true)
        Text("Your recording is kept in \(chat).").font(.caption).foregroundStyle(Palette.secondaryText)
          .frame(maxWidth: .infinity, alignment: .leading)
        Button("Open") { Task { await store.select(origin.botId) } }
          .font(.caption.weight(.semibold)).frame(minHeight: 44).contentShape(Rectangle())
          .accessibilityLabel("Open \(chat) to finish the recording")
        Button { kept.dismiss() } label: {
          Image(systemName: "xmark").font(.caption2.weight(.semibold)).frame(width: 44, height: 44).contentShape(Rectangle())
        }.buttonStyle(.plain).foregroundStyle(Palette.secondaryText).accessibilityLabel("Dismiss recording reminder")
      }
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("voiceKeptReminder")
    }
  }
}

struct VoicePlayback: Decodable { var url: String; var mime: String; var expiresAt: String? }
struct VoiceTranscript: Decodable { var text: String; var provider: String? }
extension APIClient {
  func transcribe(botId: String, audio: Data) async throws -> VoiceTranscript {
    guard audio.count <= VoiceController.maxVoiceBytes else { throw APIError(message: "Audio recordings must be 8 MB or smaller.", status: 400) }
    let boundary = "NativeVoice-\(UUID().uuidString)"
    var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"voice.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n".utf8)
    body.append(audio); body.append(Data("\r\n--\(boundary)--\r\n".utf8))
    let path = "/api/bots/\(Self.component(botId))/voice/transcribe"
    let response = try await data(
      path: path, method: "POST", body: body,
      contentType: "multipart/form-data; boundary=\(boundary)", transfersFile: true)
    return try await Self.decoded(response, from: path)
  }
}

/// A delegate callback's audio object, taken to the main actor only to compare its identity there.
/// Nothing reads or changes it off the main actor, so sending it is safe.
private struct Sent<Value: AnyObject>: @unchecked Sendable {
  let value: Value
  init(_ value: Value) { self.value = value }
}

/// Speech-to-text on this device with Apple's SpeechAnalyzer, on iOS 26 and later. It answers nil
/// when this device or language has no installed model, and then asks iOS to fetch the model for
/// next time, so the app server transcribes meanwhile. Apple's model needs no extra permission
/// beyond the microphone.
struct LocalTranscriber: Sendable {
  var transcribe: @Sendable (Data) async -> String?
  static let system = LocalTranscriber { audio in
    guard #available(iOS 26.0, *) else { return nil }
    guard let raw = await SpeechAnalyzerTranscription.text(of: audio, locale: .current) else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return raw }
    return await OnDeviceIntelligence.polishTranscript(trimmed)
  }
}

@available(iOS 26.0, *)
enum SpeechAnalyzerTranscription {
  static func text(of audio: Data, locale: Locale) async -> String? {
    guard SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
    let transcriber = SpeechTranscriber(locale: supported, preset: .transcription)
    switch await AssetInventory.status(forModules: [transcriber]) {
    case .installed: break
    case .supported:
      Task.detached(priority: .background) {
        let module = SpeechTranscriber(locale: supported, preset: .transcription)
        try? await AssetInventory.assetInstallationRequest(supporting: [module])?.downloadAndInstall()
      }
      return nil
    default: return nil
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("transcribe-\(UUID().uuidString).m4a")
    defer { try? FileManager.default.removeItem(at: url) }
    do {
      try audio.write(to: url, options: [.atomic, .completeFileProtection])
      let file = try AVAudioFile(forReading: url)
      let analyzer = SpeechAnalyzer(modules: [transcriber])
      async let text = transcriber.results.reduce(into: "") { text, result in
        if result.isFinal { text += String(result.text.characters) }
      }
      if let end = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: end)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      return try await text.trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
      return nil
    }
  }
}

/// A request to start recording in one chat as soon as its composer can, such as after the draft
/// loads. One that waits longer than `patience` lapses, so a later visit never starts the microphone.
struct ListenRequest: Equatable {
  var botId: String
  /// The account the link was opened for. Another sign-in never records from it.
  var scope: String
  /// When the link arrived, not when the chat finished opening.
  var at: Date
  static let patience: TimeInterval = 30
  func fresh(at now: Date = Date()) -> Bool { now.timeIntervalSince(at) < Self.patience }
}
