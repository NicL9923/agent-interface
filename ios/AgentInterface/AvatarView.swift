import SwiftUI
import UIKit

private struct MotionPausedKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
  /// True on the main window while a sheet covers the chat underneath, pausing hidden animations.
  var motionPaused: Bool {
    get { self[MotionPausedKey.self] }
    set { self[MotionPausedKey.self] = newValue }
  }
}

/// Low Power Mode, which caps every avatar at 30 frames a second.
@MainActor @Observable final class LowPowerMode {
  static let shared = LowPowerMode()
  private(set) var enabled = ProcessInfo.processInfo.isLowPowerModeEnabled
  @ObservationIgnored private var observer: (any NSObjectProtocol)?
  private init() {
    // Posted on any thread; the value is read again on the main actor.
    observer = NotificationCenter.default.addObserver(
      forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main
    ) { _ in
      Task { @MainActor in LowPowerMode.shared.enabled = ProcessInfo.processInfo.isLowPowerModeEnabled }
    }
  }
}

struct AvatarView: View {
  var avatar: AvatarConfig
  var state: ActivityState
  var size: CGFloat
  var name: String
  var forceReducedMotion: Bool
  /// A tool to hold while working, such as a magnifying glass during a search. Portraits and
  /// other states ignore it, as on the web.
  var prop: AvatarProp?
  /// When true, tapping a non-portrait avatar triggers a playful elastic boop and light haptic.
  var interactive: Bool
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.motionPaused) private var motionPaused
  @Environment(\.colorScheme) private var scheme
  @State private var snapshot: AvatarMotion.Snapshot
  @State private var morphFrom: PointVector?
  @State private var morphAt = Date.distantPast
  @State private var colorFrom: String?
  @State private var colorAt = Date.distantPast
  @State private var boopAt: Date?
  @State private var visible = true
  @State private var settling = true
  /// Whether this idle avatar drew its last frame with nothing but slow loops ahead of it.
  @State private var idleQuiet = false
  private let power = LowPowerMode.shared
  @State private var changes = 0
  @State private var propSince = Date()
  /// Stands in for a name, so unnamed avatars each count as their own bot.
  @State private var instance = UUID().uuidString
  /// The bot's name when the caller gave one; without a bot ID, avatars with it share gestures.
  private let botName: String?
  /// The bot's stable ID. Two bots can share a name; their avatars must still move independently.
  private let botId: String?

  init(
    avatar: AvatarConfig = AvatarConfig(), state: ActivityState = .idle, size: CGFloat = 48,
    name: String? = nil, botId: String? = nil, forceReducedMotion: Bool = false,
    prop: AvatarProp? = nil, interactive: Bool = false
  ) {
    self.avatar = avatar
    self.state = state
    self.size = size
    self.name = name ?? "Assistant"
    botName = name
    self.botId = botId
    self.forceReducedMotion = forceReducedMotion
    self.prop = prop
    self.interactive = interactive
    _snapshot = State(initialValue: .entering(state, at: Date()))
    // An avatar that never moves has no entry to settle.
    _settling = State(initialValue: !forceReducedMotion)
  }

  private var reduceMotion: Bool { systemReduceMotion || forceReducedMotion }
  private var portrait: Bool { avatar.mode == .portrait }
  private var vibeStill: Bool { !portrait && AvatarStyle.vibeConfig(avatar.vibe).still }
  private var heldProp: AvatarProp? { portrait ? nil : prop }
  /// Who the conductor sees: the conductor keeps different bots from gesturing alike.
  private var owner: String { AvatarView.motionOwner(botId: botId, name: botName, instance: instance) }
  /// Who the conductor sees: a bot's ID wins over its name; an avatar with neither is its own bot.
  static func motionOwner(botId: String?, name: String?, instance: String) -> String {
    if let botId { return "bot:" + botId }
    if let name { return "name:" + name }
    return "avatar-" + instance
  }
  /// This bot's cue for `snapshot`'s state, or nil while the avatar is still.
  private func cue(_ snapshot: AvatarMotion.Snapshot, still: Bool, at date: Date)
    -> AvatarMotion.Cue?
  {
    still
      ? nil
      : AvatarConductor.shared.cue(
        owner: owner, state: snapshot.state, since: snapshot.since.timeIntervalSinceReferenceDate,
        entered: snapshot.entered, held: heldProp != nil,
        now: date.timeIntervalSinceReferenceDate)
  }
  private var geometry: AvatarShape { avatar.drawnShape }
  private var colorHex: String { avatar.color ?? (avatar.mode == .wisp ? "#D97757" : "#1084FE") }
  private var frozen: Bool { AvatarMotion.frozenStates.contains(state) }
  private func still(_ state: ActivityState) -> Bool {
    reduceMotion || !visible || portrait || vibeStill || AvatarMotion.frozenStates.contains(state)
  }
  private func boopAge(at date: Date, isStill: Bool) -> Double? {
    guard !isStill, let boopAt else { return nil }
    let age = date.timeIntervalSince(boopAt)
    return age >= 0 && age < 0.7 ? age : nil
  }
  private func triggerBoop() {
    guard interactive, !portrait, !still(state) else { return }
    boopAt = Date()
    changes += 1
    if !reduceMotion {
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }
  }
  /// A lost connection is the app's state, said once by the connection notice: its assistants
  /// only dim, without a badge, as on the web.
  private var showsBadge: Bool { Self.badged(state, portrait: portrait) }
  static func badged(_ state: ActivityState, portrait: Bool) -> Bool {
    state != .disconnected
      && (portrait
        ? ![.idle, .thinking, .working].contains(state)
        : [.done, .failed, .interrupted, .unknown].contains(state))
  }
  /// How much the avatar is quieted: a lost connection lightly, a stopped or unknown state more.
  static func dim(_ state: ActivityState) -> (saturation: Double, opacity: Double) {
    switch state {
    case .disconnected: (0.45, 0.9)
    case .interrupted, .unknown: (0.25, 0.88)
    default: (1, 1)
    }
  }

  var body: some View {
    boopInteraction(
      ZStack(alignment: .bottomTrailing) {
        if portrait { portraitView } else { drawing }
        if showsBadge {
          // Frozen states arrive without the pop, matching their stillness.
          badge.id(state).transition(
            reduceMotion || frozen ? .identity : .scale(scale: 0.3).combined(with: .opacity))
        }
      }
      .frame(width: size, height: size)
      .animation(
        reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.55), value: state)
      .saturation(Self.dim(state).saturation).opacity(Self.dim(state).opacity)
      // Losing and regaining the connection eases in and out over 400 ms, as the web's filter does.
      .animation(reduceMotion ? nil : .timingCurve(0.22, 1, 0.36, 1, duration: 0.4), value: state == .disconnected)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("\(name): \(state.label)")
    )
    .onAppear { visible = true }
    .onDisappear { visible = false }
    .onChange(of: state) { old, new in
      let now = Date()
      snapshot = AvatarMotion.next(
        snapshot, to: new, at: now, still: still(old), prop: heldProp,
        cue: cue(snapshot, still: still(old), at: now))
      changes += 1
    }
    .onChange(of: prop) { propSince = Date() }
    .onChange(of: geometry) { old, _ in
      let now = Date()
      morphFrom = changeAnimates ? bodyPoints(at: now, previous: old) : nil
      morphAt = now
      changes += 1
    }
    .onChange(of: colorHex) { old, _ in
      colorFrom = changeAnimates ? old : nil
      colorAt = Date()
      changes += 1
    }
    .onChange(of: avatar.vibe) { changes += 1 }
    .task(id: changes) {
      // An avatar that never moves has nothing to settle until something about it changes.
      if forceReducedMotion && changes == 0 { return }
      // Entry gestures, shape morphs, and expression smoothing finish within a second.
      settling = true
      try? await Task.sleep(for: .seconds(1))
      if !Task.isCancelled { settling = false }
    }
  }

  /// Attaches tap-to-boop and button accessibility traits only when `interactive`, not a
  /// portrait, and motion is active, leaving still avatars as plain images.
  @ViewBuilder private func boopInteraction<V: View>(_ content: V) -> some View {
    if interactive && !portrait && !still(state) {
      content
        .contentShape(Rectangle())
        .onTapGesture { triggerBoop() }
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { triggerBoop() }
    } else {
      content
        .accessibilityAddTraits(.isImage)
    }
  }

  private var drawing: some View {
    let paused = AvatarMotion.timelinePaused(
      state, reduceMotion: reduceMotion || vibeStill, visible: visible,
      active: scenePhase == .active, settling: settling, motionPaused: motionPaused)
    let interval = AvatarMotion.frameInterval(
      size: Double(size), lowPower: power.enabled,
      quiet: idleQuiet && state == .idle && !settling)
    let darkSurface = scheme == .dark
    let paint = AvatarPaint(avatar: avatar, darkSurface: darkSurface)
    return TimelineView(.animation(minimumInterval: interval, paused: paused)) { timeline in
      let date = paused ? Date() : timeline.date
      let isStill = still(state)
      let current = cue(snapshot, still: isStill, at: date)
      let currentBoopAge = boopAge(at: date, isStill: isStill)
      let frame = AvatarMotion.frame(
        snapshot, at: date, still: isStill, prop: heldProp, propSince: propSince, cue: current,
        vibe: avatar.vibe, boopAge: currentBoopAge)
      // Judged over the wait for the next slow frame, with room for that frame to run late.
      let quiet: Bool = {
        guard state == .idle, !settling, currentBoopAge == nil else { return false }
        if avatar.mode == .wisp { return true }
        guard var plan = current?.plan else { return false }
        plan.tempo = AvatarMotion.vibeTempo(plan.tempo, vibe: avatar.vibe)
        return AvatarMotion.idleQuietAt(frame.t, plan, ahead: AvatarMotion.idleFrame + 0.02)
      }()
      let artwork = AvatarArtwork(
        avatar: avatar, state: state, frame: frame,
        body: bodyPath(at: date), bodyColor: bodyColor(at: date, fallback: paint.body),
        size: Double(size), darkSurface: darkSurface, paint: paint)
      // Motion can reach past the box (trails, hops), as the web SVG overflows.
      let pad = size * 0.2
      Canvas { context, _ in
        var ctx = context
        ctx.translateBy(x: pad, y: pad)
        if avatar.mode == .wisp {
          ctx.scaleBy(x: size / 100, y: size / 100)
        } else {
          ctx.scaleBy(x: size / 116, y: size / 116)
          ctx.translateBy(x: 8, y: 8)
        }
        artwork.draw(ctx)
      }
      .frame(width: size + pad * 2, height: size + pad * 2).padding(-pad)
      .onChange(of: quiet, initial: true) { _, value in idleQuiet = value }
    }
  }

  private func morphProgress(_ date: Date) -> Double {
    AvatarMotion.smoothstep(date.timeIntervalSince(morphAt) / AvatarMotion.shapeDuration)
  }
  private func bodyPoints(at date: Date, previous: AvatarShape) -> PointVector {
    let target = AvatarGeometry.sampled(previous)
    guard let morphFrom, morphProgress(date) < 1 else { return target }
    return morphFrom.mixed(with: target, morphProgress(date))
  }
  private func bodyPath(at date: Date) -> Path {
    AvatarGeometry.body(geometry, from: morphFrom, progress: morphProgress(date))
  }
  private var changeAnimates: Bool {
    Self.animatesChange(
      state: state, reduceMotion: reduceMotion || vibeStill, visible: visible,
      active: scenePhase == .active, motionPaused: motionPaused)
  }
  /// Whether a new shape or color moves into place: only while frames will come to carry it. A
  /// frozen, hidden or reduced-motion avatar draws only when something changes, so a morph it began
  /// would hold its first frame, the old shape's samples and the old color, for the second a change
  /// keeps settling.
  nonisolated static func animatesChange(
    state: ActivityState, reduceMotion: Bool, visible: Bool, active: Bool,
    motionPaused: Bool = false
  ) -> Bool {
    // A change starts the settling window, so a failed avatar animates it too.
    !AvatarMotion.timelinePaused(
      state, reduceMotion: reduceMotion, visible: visible, active: active, settling: true,
      motionPaused: motionPaused)
  }
  private func bodyColor(at date: Date, fallback: Color) -> Color {
    let progress = AvatarMotion.smoothstep(
      date.timeIntervalSince(colorAt) / AvatarMotion.shapeDuration)
    guard let colorFrom, progress < 1, let a = AvatarMotion.rgb(colorFrom),
      let b = AvatarMotion.rgb(colorHex)
    else { return fallback }
    func mix(_ x: Int, _ y: Int) -> Double { (Double(x) + Double(y - x) * progress) / 255 }
    return Color(red: mix(a.0, b.0), green: mix(a.1, b.1), blue: mix(a.2, b.2))
  }

  // Portraits never animate the face, so a ring carries their activity.
  private var portraitView: some View {
    ZStack {
      Circle().fill(Palette.rail(scheme))
      if let src = avatar.src, !src.isEmpty {
        // Decoded at the size it is drawn, not as a full transcript picture.
        AuthenticatedImage(path: src, maxPixelSize: AuthenticatedImage.pixelSize(forPoints: size)).scaledToFill()
          .frame(width: size, height: size)
          .clipShape(Circle())
      } else {
        PortraitPlaceholder().clipShape(Circle())
      }
    }.frame(width: size, height: size)
      .overlay { ring.frame(width: size + 8, height: size + 8).allowsHitTesting(false) }
  }
  @ViewBuilder private var ring: some View {
    let width = 2.5
    switch state {
    case .working, .thinking:
      // Each bot's ring turns at its own offset and pace, so rings never turn in step. One repeating rotation that Core
      // Animation runs, not a timeline redrawn 30 times a second. A new state starts a new ring at its own pace.
      PortraitRing(
        working: state == .working, offset: AvatarMotion.ringOffset(owner), width: width,
        spinning: !reduceMotion && visible && scenePhase == .active && !motionPaused
      ).id(state)
    case .waiting: Circle().strokeBorder(Palette.line, lineWidth: width)
    case .blocked: Circle().strokeBorder(Palette.attention, lineWidth: width)
    case .done: Circle().strokeBorder(Palette.accent, lineWidth: width)
    case .failed: Circle().strokeBorder(Palette.danger, lineWidth: width)
    case .idle, .disconnected, .interrupted, .unknown: EmptyView()
    }
  }

  private var badge: some View {
    let diameter = min(max(15, size * 0.34), 26)
    let surface = Palette.surface(scheme)
    return Image(systemName: badgeSymbol)
      .font(.system(size: diameter * 0.52, weight: .heavy))
      .foregroundStyle(surface)
      .frame(width: diameter, height: diameter)
      .background(badgeColor, in: Circle())
      .background(Circle().fill(surface).padding(-2))
      .offset(x: 2, y: 2)
      .accessibilityHidden(true)
  }
  private var badgeSymbol: String {
    switch state {
    case .done: "checkmark"
    case .unknown: "questionmark"
    case .interrupted, .waiting: "pause.fill"
    default: "exclamationmark"
    }
  }
  private var badgeColor: Color {
    switch state {
    case .done: Palette.accent
    case .failed: Palette.danger
    case .blocked: Palette.attention
    default: Palette.muted
    }
  }
}

/// A portrait's ring while its assistant works or thinks: one arc, or three short dashes, turning.
private struct PortraitRing: View {
  var working: Bool
  var offset: (phase: Double, pace: Double)
  var width: Double
  var spinning: Bool
  @State private var turned = false
  var body: some View {
    let period = (working ? 1.1 : 2.6) * offset.pace
    ZStack {
      if working {
        Circle().inset(by: width / 2).trim(from: 0, to: 0.32)
          .stroke(Palette.accent, lineWidth: width)
      } else {
        ForEach(0..<3) { i in
          Circle().inset(by: width / 2).trim(from: Double(i) / 3, to: Double(i) / 3 + 22 / 360)
            .stroke(Palette.accent, lineWidth: width)
        }
      }
    }.rotationEffect(.degrees(offset.phase * 360 - 90 + (turned ? 360 : 0)))
      .repeatingMotion(spinning, value: $turned, animation: .linear(duration: period).repeatForever(autoreverses: false))
  }
}

/// A neutral head-and-shoulders mark for a portrait avatar that has no image yet.
private struct PortraitPlaceholder: View {
  /// Parsed once, not on every draw.
  private static let shoulders = SVGPath.parse("M12 80 C16 60 28 51 40 51 C52 51 64 60 68 80Z")
  var body: some View {
    Canvas { context, size in
      let s = min(size.width, size.height) / 80
      context.scaleBy(x: s, y: s)
      context.fill(
        Path(ellipseIn: CGRect(x: 25, y: 16, width: 30, height: 30)),
        with: .color(Palette.muted.opacity(0.55)))
      context.fill(
        Self.shoulders,
        with: .color(Palette.muted.opacity(0.4)))
    }
  }
}
