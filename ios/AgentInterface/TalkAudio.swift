import AVFoundation
import Foundation
import os

/// The microphone and speaker for live Talk.
@MainActor protocol TalkAudioIO: AnyObject {
  /// Opens the microphone and speaker. Each microphone chunk arrives as 24 kHz mono 16-bit PCM,
  /// off the main actor. `failed` reports a stop the person did not ask for, and `cut` the voice
  /// lost without being asked, as when a headset change restarts the audio.
  func start(chunk: @escaping @Sendable (Data) -> Void, failed: @escaping @MainActor (String) -> Void,
    cut: @escaping @MainActor ([TalkPlaybackLedger.Heard]) -> Void) throws
  /// Queues the voice's 24 kHz mono 16-bit PCM for one output item.
  func play(_ pcm: Data, item: String)
  /// Stops the voice at once. Answers each item with audio still to play and how much of it was
  /// heard, so the voice model can forget what the person never heard.
  func interrupt() -> [TalkPlaybackLedger.Heard]
  func setMuted(_ muted: Bool)
  func stop()
  /// How loud Talk is right now, 0...1: the person's microphone while unmuted, or the voice as it
  /// plays, whichever is louder. Read by the meter on each frame, so it is never observed.
  var level: Double { get }
}

extension TalkAudioIO {
  var level: Double { 0 }
}

/// What the voice queued and how far it played, in output frames of the host clock. Each chunk is a
/// segment: one queued after the player ran dry starts at the clock's current time, and the silence
/// before it is not counted as heard. Items can overlap in the queue, as a filler still playing
/// when the answer arrives.
struct TalkPlaybackLedger: Equatable {
  struct Heard: Equatable { var item: String; var milliseconds: Int }
  static let rate: Double = 24_000
  /// How long a finished item stays counted, longer than any look-back a recovery makes.
  static let retention: Int64 = 24_000
  private struct Segment: Equatable { var item: String; var start: Int64; var frames: Int64 }
  private var segments: [Segment] = []
  private var end: Int64 = 0

  mutating func schedule(item: String, frames: Int, at now: Int64) {
    if end < now { end = now }
    // Earlier items that finished playing a while ago need no truncation. The newest item may
    // still stream more audio, so its played segments stay counted.
    let finished = Set(segments.map(\.item)).filter { name in
      name != item && !segments.contains { $0.item == name && $0.start + $0.frames > now - Self.retention }
    }
    if !finished.isEmpty { segments.removeAll { finished.contains($0.item) } }
    segments.append(Segment(item: item, start: end, frames: Int64(frames)))
    end += Int64(frames)
  }
  /// Each item with audio still to play at `now`, in queue order, with how much of it was heard:
  /// the one playing up to where it is, and any not reached yet at zero.
  func unheard(at now: Int64) -> [Heard] {
    var items: [String] = []
    for segment in segments where segment.start + segment.frames > now && !items.contains(segment.item) { items.append(segment.item) }
    return items.map { item in
      let played = segments.filter { $0.item == item }.reduce(Int64(0)) { $0 + min(max(now - $1.start, 0), $1.frames) }
      return Heard(item: item, milliseconds: Int((Double(played) * 1000 / Self.rate).rounded(.down)))
    }
  }
  mutating func reset() { self = TalkPlaybackLedger() }
}

enum TalkPCM {
  /// Little-endian 16-bit samples as floats for the player.
  static func floats(_ data: Data) -> [Float] {
    var result = [Float](repeating: 0, count: data.count / 2)
    result.withUnsafeMutableBufferPointer { if let base = $0.baseAddress { fill(base, from: data) } }
    return result
  }
  /// Writes the samples straight into a player buffer, with no array in between. Answers the count.
  @discardableResult static func fill(_ target: UnsafeMutablePointer<Float>, from data: Data) -> Int {
    let count = data.count / 2
    data.withUnsafeBytes { raw in
      for index in 0..<count {
        target[index] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32_768
      }
    }
    return count
  }
}

/// How loud a stretch of 16-bit audio is, as the Talk meter shows it: 0 for silence, 1 for loud
/// speech, on a decibel scale so quiet speech still moves the bars.
enum TalkLevel {
  /// Full-scale decibels shown as an empty meter and as a full one.
  static let floor = -50.0
  static let ceiling = -10.0
  /// How fast the meter rises and falls toward each new reading, per reading.
  static let attack = 0.6
  static let release = 0.25

  /// Root mean square of the samples, as a fraction of full scale.
  static func rms(_ samples: UnsafeBufferPointer<Int16>) -> Double {
    guard !samples.isEmpty else { return 0 }
    var sum = 0.0
    for sample in samples { let value = Double(sample); sum += value * value }
    return (sum / Double(samples.count)).squareRoot() / 32_768
  }
  /// Root mean square of little-endian 16-bit PCM bytes, as a fraction of full scale.
  static func rms(pcm data: Data) -> Double {
    data.withUnsafeBytes { rms(raw: $0, from: 0, count: $0.count / 2) }
  }
  /// Root mean square of `count` little-endian 16-bit samples starting at sample `first`.
  static func rms(raw: UnsafeRawBufferPointer, from first: Int, count: Int) -> Double {
    guard count > 0, (first + count) * 2 <= raw.count else { return 0 }
    var sum = 0.0
    for index in first..<(first + count) {
      let value = Double(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)))
      sum += value * value
    }
    return (sum / Double(count)).squareRoot() / 32_768
  }
  /// A root mean square as the meter's 0...1.
  static func normalized(rms: Double) -> Double {
    guard rms > 0, rms.isFinite else { return 0 }
    let decibels = 20 * log10(rms)
    return min(max((decibels - floor) / (ceiling - floor), 0), 1)
  }
  static func level(pcm data: Data) -> Double { normalized(rms: rms(pcm: data)) }
  /// One step from the meter's last level toward a new reading: quick to rise, slower to fall.
  static func smoothed(_ previous: Double, toward next: Double) -> Double {
    let target = min(max(next, 0), 1)
    let value = previous + (target - previous) * (target > previous ? attack : release)
    return min(max(value, 0), 1)
  }
}

/// The voice's loudness over the time it plays, in output frames of the same host clock as
/// `TalkPlaybackLedger`, so the meter follows what the person hears rather than what arrived.
struct TalkPlaybackEnvelope: Equatable {
  /// 50 milliseconds at 24 kHz: fine enough for the meter, coarse enough to stay small.
  static let window = 1_200
  private struct Point: Equatable { var start: Int64; var frames: Int64; var level: Double }
  private var points: [Point] = []
  private var end: Int64 = 0

  /// Queues one chunk's loudness, starting where the last chunk ends or now if the voice ran dry.
  mutating func schedule(pcm data: Data, at now: Int64) {
    if end < now { end = now }
    points.removeAll { $0.start + $0.frames <= now }
    data.withUnsafeBytes { raw in
      let frames = raw.count / 2
      var offset = 0
      while offset < frames {
        let length = min(Self.window, frames - offset)
        let level = TalkLevel.normalized(rms: TalkLevel.rms(raw: raw, from: offset, count: length))
        points.append(Point(start: end, frames: Int64(length), level: level))
        end += Int64(length)
        offset += length
      }
    }
  }
  /// The loudness playing at `now`, 0 when nothing plays.
  func level(at now: Int64) -> Double {
    points.first { $0.start <= now && now < $0.start + $0.frames }?.level ?? 0
  }
  mutating func reset() { self = TalkPlaybackEnvelope() }
}

/// The microphone's smoothed level, written on the audio thread and read on the main actor.
final class TalkLevelMeter: Sendable {
  private let value = OSAllocatedUnfairLock(initialState: 0.0)
  var current: Double { value.withLock { $0 } }
  func update(_ reading: Double) { value.withLock { $0 = TalkLevel.smoothed($0, toward: reading) } }
  func reset() { value.withLock { $0 = 0 } }
}

/// Whether the person muted the microphone, read on the audio thread.
private final class MuteFlag: Sendable {
  private let value = OSAllocatedUnfairLock(initialState: false)
  var muted: Bool {
    get { value.withLock { $0 } }
    set { value.withLock { $0 = newValue } }
  }
}

/// AVAudioEngine with Apple's voice processing, which cancels the voice's own echo, so the person
/// can interrupt it without headphones. The session keeps running with the screen locked.
@MainActor final class TalkEngine: TalkAudioIO {
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TalkPlaybackLedger.rate, channels: 1, interleaved: false)!
  private let mute = MuteFlag()
  private let microphone = TalkLevelMeter()
  private var ledger = TalkPlaybackLedger()
  private var envelope = TalkPlaybackEnvelope()
  private var chunk: (@Sendable (Data) -> Void)?
  private var failed: (@MainActor (String) -> Void)?
  private var cut: (@MainActor ([TalkPlaybackLedger.Heard]) -> Void)?
  private var observers: [NSObjectProtocol] = []
  private var running = false
  private var sessionActive = false

  func start(chunk: @escaping @Sendable (Data) -> Void, failed: @escaping @MainActor (String) -> Void,
    cut: @escaping @MainActor ([TalkPlaybackLedger.Heard]) -> Void) throws {
    self.chunk = chunk
    self.failed = failed
    self.cut = cut
    let session = AVAudioSession.sharedInstance()
    var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
    if #available(iOS 26.0, *) { options.insert(.allowBluetoothHFP) } else { options.insert(.allowBluetooth) }
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
    try session.setActive(true)
    sessionActive = true
    try engine.inputNode.setVoiceProcessingEnabled(true)
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: output)
    try begin()
    let center = NotificationCenter.default
    // A headset coming or going changes the engine's formats; it stops and needs a new tap.
    observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.restart() }
    })
    observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      let began = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue
      MainActor.assumeIsolated { if began { self?.fail("Talk ended when another app took the audio.") } }
    })
  }

  private func begin() throws {
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw APIError(message: "No microphone was found. Connect one, then start Talk again.", status: 0)
    }
    input.removeTap(onBus: 0)
    input.installTap(onBus: 0, bufferSize: 2_400, format: format, block: try Self.tap(from: format, mute: mute, meter: microphone, chunk: chunk ?? { _ in }))
    engine.prepare()
    try engine.start()
    player.play()
    ledger.reset()
    envelope.reset()
    running = true
  }

  /// Built away from the main actor: the engine calls it on its own audio thread.
  /// The block only converts, measures and hands the bytes on; encoding and sending happen elsewhere.
  nonisolated private static func tap(from format: AVAudioFormat, mute: MuteFlag, meter: TalkLevelMeter,
    chunk: @escaping @Sendable (Data) -> Void) throws
    -> AVAudioNodeTapBlock
  {
    guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: TalkPlaybackLedger.rate, channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: format, to: target)
    else { throw APIError(message: "The microphone could not start. Close other apps using it, then try again.", status: 0) }
    nonisolated(unsafe) let unsafeConverter = converter
    return { buffer, _ in
      guard !mute.muted else { meter.update(0); return }
      let capacity = AVAudioFrameCount((Double(buffer.frameLength) * target.sampleRate / format.sampleRate).rounded(.up)) + 16
      guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
      nonisolated(unsafe) var given = false
      var problem: NSError?
      let status = unsafeConverter.convert(to: out, error: &problem) { _, state in
        if given { state.pointee = .noDataNow; return nil }
        given = true
        state.pointee = .haveData
        return buffer
      }
      guard status != .error, out.frameLength > 0, let samples = out.int16ChannelData else { return }
      let frames = Int(out.frameLength)
      meter.update(TalkLevel.normalized(rms: TalkLevel.rms(UnsafeBufferPointer(start: samples[0], count: frames))))
      chunk(Data(bytes: samples[0], count: frames * 2))
    }
  }

  /// A headset coming or going stops the engine and drops the queued voice, so the model is told
  /// what was heard before the microphone and speaker start again.
  private func restart() {
    guard running else { return }
    // The engine stopped before this notification ran, so playback ended a moment ago. Counting from
    // a little earlier errs toward unheard: the voice may repeat a word, but never skips one.
    let lost = ledger.unheard(at: now - Int64(Self.stopAllowance * TalkPlaybackLedger.rate))
    engine.stop()
    do { try begin() } catch { fail("The microphone stopped. Start Talk again."); return }
    if !lost.isEmpty { cut?(lost) }
  }

  /// The host clock in output frames. The voice plays in real time, and unlike the player's own
  /// clock this one keeps counting when a configuration change has already stopped the engine.
  private let origin = ContinuousClock.now
  /// How long before a configuration change reaches the app the engine may already have stopped.
  static let stopAllowance = 0.25
  private var now: Int64 {
    let elapsed = origin.duration(to: .now).components
    return Int64((Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18) * TalkPlaybackLedger.rate)
  }

  /// Stays on the main actor on purpose: the ledger and the cut items must see each chunk in the
  /// order it arrived, or speech that interrupts the voice could let a late chunk play after it.
  /// The conversion writes straight into the player's buffer, with no array in between.
  func play(_ pcm: Data, item: String) {
    guard running else { return }
    let frames = pcm.count / 2
    guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(frames)),
      let channel = buffer.floatChannelData
    else { return }
    TalkPCM.fill(channel[0], from: pcm)
    buffer.frameLength = AVAudioFrameCount(frames)
    let at = now
    ledger.schedule(item: item, frames: frames, at: at)
    envelope.schedule(pcm: pcm, at: at)
    player.scheduleBuffer(buffer)
    if !player.isPlaying { player.play() }
  }

  func interrupt() -> [TalkPlaybackLedger.Heard] {
    let heard = ledger.unheard(at: now)
    player.stop()
    ledger.reset()
    envelope.reset()
    if running { player.play() }
    return heard
  }

  func setMuted(_ muted: Bool) {
    mute.muted = muted
    if muted { microphone.reset() }
  }

  var level: Double {
    guard running else { return 0 }
    return max(microphone.current, envelope.level(at: now))
  }

  private func fail(_ message: String) {
    let failed = failed
    stop()
    failed?(message)
  }

  func stop() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    chunk = nil
    failed = nil
    cut = nil
    if running {
      running = false
      engine.inputNode.removeTap(onBus: 0)
      player.stop()
      engine.stop()
    }
    envelope.reset()
    microphone.reset()
    if sessionActive {
      sessionActive = false
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }
}
