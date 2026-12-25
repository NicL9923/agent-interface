import SwiftUI

/// The composer's Talk button, beside Record voice. An older server reports no liveVoice, and then
/// there is no button at all.
struct TalkButton: View {
  var talk: TalkController
  var bot: Bot
  var capability: Capability?
  /// Another use of the microphone, such as a recording, is under way.
  var busy: Bool
  var connected: Bool
  var beforeStart: () -> Void = {}
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 20
  var body: some View {
    if let capability {
      Button {
        if talk.live { talk.end() }
        else if capability.supported { beforeStart(); talk.start() }
        else { talk.explain(capability.reason ?? "Live Talk is unavailable on this server.") }
      } label: {
        Image(systemName: talk.live ? "waveform.circle.fill" : "waveform").font(.system(size: min(iconSize, 28)))
          .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityLabel(talk.live ? "End talk" : "Talk live with \(bot.name)")
      .accessibilityHint(talk.live ? "" : capability.supported ? "Talk with \(bot.name) out loud. It hears you and answers as you go." : capability.reason ?? "")
      .accessibilityAddTraits(talk.live ? .isSelected : [])
      .accessibilityIdentifier("talkButton")
      .disabled(!talk.live && (busy || !connected))
      // A start, an end and a failure each feel different, so Talk can be used without looking.
      .sensoryFeedback(trigger: talk.live) { _, live in live ? SensoryFeedback.start : talk.error.isEmpty ? SensoryFeedback.stop : SensoryFeedback.error }
    }
  }
}

/// The live conversation above the composer: what is happening, the latest words from each side,
/// mute and end. Idle, it shows why Talk stopped until dismissed.
struct TalkPanel: View {
  var talk: TalkController
  var name: String
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var transition: AnyTransition {
    reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity)
  }
  private var motion: Animation? { reduceMotion ? nil : .snappy(duration: 0.25) }
  var body: some View {
    switch talk.status {
    case .idle:
      if !talk.error.isEmpty || !talk.notice.isEmpty { message.transition(transition) }
    case .connecting, .live:
      live.transition(transition)
    }
  }
  private var message: some View {
    let failed = !talk.error.isEmpty
    return HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: failed ? "exclamationmark.triangle" : "waveform").foregroundStyle(failed ? Palette.danger : Palette.muted)
        .accessibilityHidden(true)
      Text(failed ? talk.error : talk.notice).font(.footnote).foregroundStyle(failed ? Palette.danger : .primary)
        .frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("talkMessage")
      Button { talk.dismiss() } label: {
        Image(systemName: "xmark").font(.footnote.weight(.semibold)).frame(width: 44, height: 44).contentShape(Rectangle())
      }.buttonStyle(.borderless).accessibilityLabel("Dismiss")
    }.padding(.leading, 12).padding(.trailing, 2)
      .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
  }
  private var statusText: String {
    switch talk.status {
    case .idle: ""
    case .connecting: "Connecting…"
    case .live(.listening): "Listening"
    case .live(.thinking): "\(name) is thinking"
    case .live(.working): "\(name) is working on it"
    case .live(.speaking): "\(name) is speaking"
    }
  }
  private var live: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) {
        TalkMeter(mode: meterMode) { talk.audioLevel }
        Text(statusText + (talk.muted ? " · muted" : "")).font(.subheadline.weight(.semibold))
          .contentTransition(.opacity)
          .frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("talkStatus")
          .accessibilityAddTraits(.updatesFrequently)
        Button { talk.toggleMute() } label: {
          Label(talk.muted ? "Unmute" : "Mute", systemImage: talk.muted ? "mic.slash" : "mic").font(.footnote.weight(.semibold))
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }.buttonStyle(.bordered).disabled(talk.status == .connecting)
          .accessibilityLabel("Mute microphone").accessibilityValue(talk.muted ? "On" : "Off")
          .accessibilityIdentifier("talkMute")
        Button { talk.end() } label: {
          Label("End", systemImage: "stop.fill").font(.footnote.weight(.semibold)).foregroundStyle(Palette.onAccent)
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
          .buttonStyle(.borderedProminent).tint(Palette.danger).accessibilityLabel("End talk")
          .accessibilityIdentifier("talkEnd")
      }.dynamicTypeSize(...DynamicTypeSize.accessibility2)
      if !talk.captions.you.isEmpty || !talk.captions.assistant.isEmpty {
        ScrollViewReader { proxy in
          ScrollView {
            VStack(alignment: .leading, spacing: 4) {
              if !talk.captions.you.isEmpty { caption("You", talk.captions.you) }
              if !talk.captions.assistant.isEmpty { caption(name, talk.captions.assistant) }
              Color.clear.frame(height: 1).id("talk-captions-end")
            }
          }
          .frame(maxHeight: 112)
          .onChange(of: talk.captions.you) { _, _ in scrollCaptions(proxy) }
          .onChange(of: talk.captions.assistant) { _, _ in scrollCaptions(proxy) }
          .onAppear { scrollCaptions(proxy) }
        }.accessibilityElement(children: .combine).accessibilityIdentifier("talkCaptions")
      }
      if !talk.error.isEmpty {
        Text(talk.error).font(.footnote).foregroundStyle(Palette.danger).transition(.opacity)
      }
    }.padding(12)
      .animation(motion, value: talk.status)
      .animation(motion, value: talk.muted)
      .animation(motion, value: talk.error)
      .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Palette.line, lineWidth: 1))
      .accessibilityElement(children: .contain).accessibilityLabel("Live talk with \(name)")
  }
  /// The meter follows real audio while someone is speaking, breathes while waiting on the voice,
  /// and rests while the person's own microphone is muted and nothing plays.
  private var meterMode: TalkMeter.Mode {
    switch talk.status {
    case .idle: .resting
    case .connecting, .live(.thinking), .live(.working): .breathing
    case .live(.listening): talk.muted ? .resting : .level
    case .live(.speaking): .level
    }
  }
  private func scrollCaptions(_ proxy: ScrollViewProxy) {
    Task { @MainActor in
      if reduceMotion { proxy.scrollTo("talk-captions-end", anchor: .bottom) }
      else { withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("talk-captions-end", anchor: .bottom) } }
    }
  }
  private func caption(_ who: String, _ text: String) -> some View {
    (Text(who + "  ").font(.caption.weight(.semibold)).foregroundStyle(Palette.muted) + Text(text).font(.footnote))
      .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Five bars that follow how loud Talk really is: the person while listening, the voice while it
/// speaks. While waiting on the voice they breathe slowly; muted, connecting with Reduce Motion, or
/// idle, they rest.
struct TalkMeter: View {
  enum Mode: Equatable { case level, breathing, resting }
  var mode: Mode
  /// Read once per frame, so the audio level never needs to be observed.
  var level: () -> Double
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 20, paused: mode == .resting || reduceMotion)) { context in
      let time = context.date.timeIntervalSinceReferenceDate
      let energy = mode == .level && !reduceMotion ? level() : 0
      HStack(alignment: .center, spacing: 2) {
        ForEach(0..<5, id: \.self) { index in
          Capsule().fill(Palette.accent)
            .frame(width: 3, height: 18 * Self.height(index, mode: reduceMotion ? .resting : mode, energy: energy, time: time))
        }
      }.frame(width: 23, height: 18)
    }.accessibilityHidden(true)
  }
  /// The middle bars carry the most, so the meter reads as one voice rather than five.
  static let weights: [Double] = [0.55, 0.8, 1, 0.8, 0.55]
  static let rest = 0.25
  /// Each bar's height as a fraction of the meter, always within `rest...1`.
  static func height(_ index: Int, mode: Mode, energy: Double, time: TimeInterval) -> Double {
    let phase = Double(index)
    switch mode {
    case .resting: return rest
    case .breathing: return rest + 0.15 * (0.5 + 0.5 * sin(time * 2.2 + phase * 0.7))
    case .level:
      let shimmer = 0.85 + 0.15 * sin(time * 9 + phase * 1.3)
      let value = rest + (1 - rest) * min(max(energy, 0), 1) * weights[index % weights.count] * shimmer
      return min(max(value, rest), 1)
    }
  }
}
