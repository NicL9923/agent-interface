import SwiftUI

/// A small tool the avatar holds while the harness runs a recognizable kind of tool. It mirrors
/// `avatarProp` in src/components/avatar-motion.ts, including the order of the checks.
enum AvatarProp: String, CaseIterable, Equatable {
  case search, computer, read, write

  /// Name fragments per prop, checked in case order. Each list is the web's regex alternation.
  static let tools: [(AvatarProp, [String])] = [
    (.search, ["search", "find", "grep", "lookup", "fetch", "extract", "browse", "browser", "navigate", "crawl", "scrape", "vision"]),
    (.computer, ["terminal", "shell", "bash", "exec", "process", "code", "computer", "ssh", "command"]),
    (.read, ["read", "view", "skill", "open", "load", "list"]),
    (.write, ["write", "patch", "edit", "create", "save", "update", "note", "todo", "memory", "remind", "draft", "generate"]),
  ]
  /// Picks a prop from the harness's tool name; unknown tools keep the plain working motion.
  static func from(tool: String?) -> AvatarProp? {
    guard let name = tool?.lowercased(), !name.isEmpty else { return nil }
    return tools.first { _, fragments in fragments.contains { name.contains($0) } }?.0
  }
  /// The prop for the most recent running tool call, as the web conversation chooses it.
  static func from(toolCalls: [ToolCall]?) -> AvatarProp? {
    from(tool: toolCalls?.last { $0.status == "running" }?.name)
  }
}

/// Pure motion model for the avatar rig. It mirrors src/components/avatar-motion.ts number
/// for number. Time is seconds since the avatar entered its current state. Which named gestures
/// play, and when, arrives as a `Plan` from `AvatarConductor`, which keeps any two bots from
/// playing the same one at once.
enum AvatarMotion {
  static let tau = Double.pi * 2
  static let celebration = 1.8
  /// One working loop at an even pace: a scan, then a spin.
  static let workCycle = 3.8
  static let workSpin = 0.95
  /// One sweep of the working scan, which is also the usual wait between spins.
  static let workScan = workCycle - workSpin
  /// Pondering between thinking beats, and the beat itself: an idea or a tumble.
  static let thinkPonder = 5.0
  static let thinkBeat = 1.4
  /// One thinking loop: ponder one way, glance the other, then a beat.
  static let thinkCycle = thinkPonder + thinkBeat
  /// The eyes glance toward the beat's side this long before the beat.
  static let glanceLead = 1.8
  /// Seconds between idle gestures, on average.
  static let idleGesture = 9.0
  static let idleGestureLength = 1.4
  /// Radius of the imaginary sphere the face is painted on, in body units.
  static let faceRadius = 42.0
  static let expressionTime = 0.09
  static let morphTime = 0.13
  static let shapeDuration = 0.28
  /// States whose meaning is "nothing is happening right now" never move. An unrecognized
  /// state also stays still, because motion would claim activity the app cannot confirm.
  static let frozenStates: Set<ActivityState> = [.disconnected, .interrupted, .unknown]

  static func clamp(_ value: Double, _ low: Double = 0, _ high: Double = 1) -> Double {
    min(max(value, low), high)
  }
  static func smoothstep(_ t: Double) -> Double {
    let x = clamp(t)
    return x * x * (3 - 2 * x)
  }
  static func easeInOut(_ t: Double) -> Double {
    let x = clamp(t)
    return x < 0.5 ? 4 * x * x * x : 1 - pow(-2 * x + 2, 3) / 2
  }
  static func easeOut(_ t: Double) -> Double { 1 - pow(1 - clamp(t), 3) }
  /// Deterministic noise so motion is varied but reproducible in tests.
  static func hash(_ n: Double) -> Double {
    let x = sin(n * 127.1 + 311.7) * 43758.5453
    return x - floor(x)
  }

  struct Pose: Equatable {
    var yaw = 0.0
    var lift = 0.0
    var shiftX = 0.0
    var roll = 0.0
    var scaleX = 1.0
    var scaleY = 1.0
    var gazeX = 0.0
    var gazeY = 0.0
    var blink = 1.0
    var trails = 0.0
    var sweep = 0.0
    var symbolTilt = 0.0
    /// Vertical turn of the face, in radians; a full turn rolls the eyes over the top and back.
    var pitch = 0.0
    /// Momentary eye size, for a pop of surprise.
    var eyeScale = 1.0
    /// Emphasis marks beside the head, from 0 (none) to 1.
    var ticks = 0.0
    /// Which side the marks appear on: -1 left, 1 right.
    var tickSide = 1.0
  }
  static let restingPose = Pose()

  /// Named gestures. Idle avatars tilt, peek, hop or double take; working ones spin; thinking
  /// ones end each loop in an idea or a tumble; a completion twirls or cheers; a failure shakes;
  /// a block nudges its exclamation mark; and any state change can boop.
  enum GestureKind: String, CaseIterable, Sendable {
    case tilt, peek, hop, doubleTake, spin, idea, tumble, twirl, cheer, shake, nudge, boop

    var length: Double {
      switch self {
      case .tilt, .peek, .hop, .doubleTake: AvatarMotion.idleGestureLength
      case .spin: AvatarMotion.workSpin
      case .idea, .tumble: AvatarMotion.thinkBeat
      case .twirl, .cheer: AvatarMotion.celebration
      case .shake, .boop: 0.45
      case .nudge: 0.5
      }
    }
    /// Gestures that read alike share a look: a working spin and a completion twirl both spin
    /// with trails, a cheer is two hops, and a double take and an idea both pop wide eyes and
    /// marks. Only one bot at a time may show a look.
    var look: String {
      switch self {
      case .cheer: "hop"
      case .doubleTake, .idea: "marks"
      case .twirl: "spin"
      default: rawValue
      }
    }
  }
  /// A granted gesture: what, toward which side (-1 left, 1 right), and when, in seconds since
  /// state entry.
  struct Gesture: Equatable, Sendable {
    var kind: GestureKind
    var side: Double
    var start: Double
  }
  struct Plan: Equatable, Sendable {
    /// The current or next gesture in this state.
    var gesture: Gesture? = nil
    /// The gesture before it, whose expression may still be easing out.
    var previous: Gesture? = nil
    /// When the state-change boop starts, if it plays at all.
    var boop: Double? = nil
    /// This bot's own offset and pace for its continuous loops, so bots never move in step.
    var phase = 0.0
    var tempo = 1.0
  }
  /// A lone avatar with no gestures, as in a still preview or a pure-model test.
  static let soloPlan = Plan()
  /// What one bot is doing in one state: when it entered the state, in seconds since the
  /// reference date, and its plan. Every avatar of that bot in that state reads the same cue.
  struct Cue: Equatable, Sendable {
    var since: Double
    var plan: Plan
  }
  /// The clock that drives a bot's continuous loops: wander, breath, scan, sway and blinks.
  static func motionClock(_ t: Double, _ plan: Plan) -> Double { t * plan.tempo + 60 * plan.phase }
  /// Seconds into `gesture` at t, or -1 when it is not playing then.
  static func into(_ gesture: Gesture?, _ t: Double, _ kind: GestureKind? = nil) -> Double {
    guard let gesture, kind == nil || gesture.kind == kind else { return -1 }
    let u = t - gesture.start
    return u >= 0 && u < gesture.kind.length ? u : -1
  }

  /// Whether the drawing timeline can stop. Frozen states never tick; a failure
  /// ticks only while its entry shake and expression settle.
  static func timelinePaused(
    _ state: ActivityState, reduceMotion: Bool, visible: Bool, active: Bool, settling: Bool,
    motionPaused: Bool = false
  ) -> Bool {
    if reduceMotion || !visible || !active || motionPaused || frozenStates.contains(state) { return true }
    return state == .failed && !settling
  }

  /// How long an idle avatar waits between frames while only its slow loops move.
  static let idleFrame = 0.083
  static let blinkPeriod = 4.6
  static let blinkLength = 0.16
  static let wanderSpan = 2.8
  /// Whether an idle avatar only breathes and sways from t until t + ahead seconds. Those loops
  /// move well under a pixel a frame, so they can be drawn about twelve times a second. A blink, a
  /// shift of gaze, a gesture or an arrival's pop needs every frame. Only how often the pose is
  /// drawn depends on this, never the pose itself. Mirrors the web's `idleQuietAt`.
  static func idleQuietAt(_ t: Double, _ plan: Plan, ahead: Double) -> Bool {
    func overlaps(_ start: Double, _ length: Double, _ from: Double, _ to: Double) -> Bool {
      start < to && start + length > from
    }
    let from = motionClock(t, plan), to = motionClock(t + ahead, plan)
    var k = floor(from / blinkPeriod) - 1
    while k <= floor(to / blinkPeriod) {
      let at = k * blinkPeriod + 1.4 + hash(k) * 2.4
      for start in hash(k + 7) > 0.72 ? [at, at + 0.28] : [at] where overlaps(start, blinkLength, from, to) {
        return false
      }
      k += 1
    }
    // The eyes blend to a new target over 0.24 s and the head follows 0.18 s later.
    var n = floor(from / wanderSpan)
    while n <= floor(to / wanderSpan) {
      if overlaps(n * wanderSpan, 0.42, from, to) { return false }
      n += 1
    }
    for gesture in [plan.gesture, plan.previous].compactMap({ $0 })
    where overlaps(gesture.start, gesture.kind.length, t, t + ahead) {
      return false
    }
    return plan.boop.map { !overlaps($0, 0.8, t, t + ahead) } ?? true
  }
  /// Seconds between drawn frames: `idleFrame` while an idle avatar stays quiet until its next
  /// frame, otherwise full rate, at most 30 frames a second for small avatars and in Low Power Mode.
  static func frameInterval(size: Double, lowPower: Bool, quiet: Bool) -> Double {
    quiet ? idleFrame : size >= 56 && !lowPower ? 1.0 / 60 : 1.0 / 30
  }

  static func blinkAt(_ t: Double) -> Double {
    var openness = 1.0
    let base = floor(t / blinkPeriod)
    for k in [base - 1, base] {
      let at = k * blinkPeriod + 1.4 + hash(k) * 2.4
      for start in hash(k + 7) > 0.72 ? [at, at + 0.28] : [at] {
        let d = t - start
        if d >= 0 && d < blinkLength { openness = min(openness, 1 - sin(Double.pi * d / blinkLength) * 0.92) }
      }
    }
    return openness
  }

  static func wander(_ t: Double, span: Double = wanderSpan) -> (x: Double, y: Double) {
    func target(_ segment: Double) -> (Double, Double) {
      hash(segment + 13) < 0.35 ? (0, 0) : (hash(segment) * 2 - 1, (hash(segment + 31) * 2 - 1) * 0.5)
    }
    let segment = floor(t / span)
    let blend = smoothstep((t - segment * span) / 0.24)
    let from = target(segment - 1)
    let to = target(segment)
    return (from.0 + (to.0 - from.0) * blend, from.1 + (to.1 - from.1) * blend)
  }

  /// 0 to 1 over [start, end], eased.
  static func span(_ t: Double, _ start: Double, _ end: Double) -> Double {
    smoothstep((t - start) / (end - start))
  }
  /// Up then back down over [start, end]: 0 at both ends, 1 in the middle.
  static func hump(_ t: Double, _ start: Double, _ end: Double) -> Double {
    t <= start || t >= end ? 0 : sin(Double.pi * (t - start) / (end - start))
  }

  /// Thinking: eyes shrink to dots and look up to one side, then dart to the other with the body
  /// following a beat later. Each loop ends in a beat: a squash and pop of wide eyes with
  /// emphasis marks (an idea), or a hop that rolls the face over the top (a tumble). The beat's
  /// side is where the eyes end up, and the next loop starts looking there.
  static func thinkPose(_ start: Pose, _ t: Double, _ c: Double, _ beat: Gesture?) -> Pose {
    var pose = start
    let side = beat?.side ?? 1
    // The eyes switch sides in 0.14 s; the head follows over 0.4 s.
    let glance = (beat?.start ?? 0) - glanceLead
    func toward(_ from: Double, _ to: Double) -> Double {
      beat == nil ? -1 : 2 * span(t, glance + from, glance + to) - 1
    }
    let eyes = side * toward(0, 0.14)
    let head = side * toward(0.06, 0.46)
    let drift = sin(c * 1.1)
    pose.gazeX = eyes * (0.5 + 0.12 * drift)
    pose.gazeY = -0.8 + 0.08 * sin(c * 0.9)
    pose.yaw = head * 0.2
    pose.roll = head * 5 + drift * 1.2
    let b = sin(c * 2.1)
    pose.scaleY *= 1 + 0.016 * b
    pose.scaleX *= 1 - 0.01 * b
    pose.lift = -1.5 - b
    let u = into(beat, t)
    guard let beat, u >= 0 else { return pose }
    // Both beats start from a squash that gathers the body.
    let squash = hump(u, 0, 0.42)
    pose.scaleY *= 1 - 0.08 * squash
    pose.scaleX *= 1 + 0.05 * squash
    if beat.kind == .idea {
      let pop = hump(u, 0.3, 0.85)
      pose.scaleY *= 1 + 0.07 * pop
      pose.scaleX *= 1 - 0.035 * pop
      pose.lift -= 4 * pop
      // The idea lands facing forward with wide eyes, marks on the side it was looking.
      let forward = span(u, 0.25, 0.5) * (1 - span(u, 1.05, 1.4))
      pose.gazeX *= 1 - 0.8 * forward
      pose.gazeY += 0.55 * forward
      pose.yaw *= 1 - forward
      pose.roll *= 1 - 0.7 * forward
      pose.eyeScale = u < 0.3 ? 1 : 1 + 0.22 * pow(hump(u, 0.3, 1.3), 0.6)
      pose.ticks = u < 0.32 ? 0 : popIn((u - 0.32) / 0.3) * (1 - span(u, 0.95, 1.3))
      pose.tickSide = side
    } else {
      let s = clamp((u - 0.3) / 0.8)
      pose.pitch = tau * easeInOut(s)
      pose.lift -= 3.5 * sin(Double.pi * s)
      pose.gazeY *= 1 - hump(u, 0.3, 1.1)
    }
    return pose
  }

  /// A stable number per name, for motion that cannot go through the conductor, such as a
  /// portrait's ring.
  static func motionSeed(_ name: String) -> Double {
    var seed = 0
    for unit in name.utf16 { seed = (seed * 31 + Int(unit)) % 997 }
    return Double(seed)
  }
  /// A portrait ring's offset into its turn, as a fraction, and its pace, so rings never turn
  /// in step.
  static func ringOffset(_ name: String) -> (phase: Double, pace: Double) {
    let seed = motionSeed(name)
    return (hash(seed + 41), 0.9 + 0.2 * hash(seed + 43))
  }
  /// Now and then an idle avatar does something small: a curious head tilt, a peek to one side,
  /// a hop, or a double take with emphasis marks. Each lasts about 1.4 s.
  static func idleGesturePose(_ start: Pose, _ t: Double, _ gesture: Gesture?) -> Pose {
    var pose = start
    let g = into(gesture, t)
    guard let gesture, g >= 0 else { return pose }
    let side = gesture.side
    let e = span(g, 0, 0.25) * (1 - span(g, 1.05, 1.4))
    switch gesture.kind {
    case .tilt:  // A curious tilt toward one side, eyes a little wider.
      pose.roll += side * 13 * e
      pose.gazeX += (side * 0.6 - pose.gazeX) * e
      pose.gazeY += (-0.3 - pose.gazeY) * e
      pose.eyeScale = 1 + 0.12 * e
    case .peek:  // A peek: the head turns a quarter so the far eye shrinks.
      pose.yaw += (side * 0.55 - pose.yaw) * e
      pose.gazeX += (side * 0.9 - pose.gazeX) * e
      pose.shiftX += side * 1.5 * e
    case .hop:  // A hop: gather, spring up, land.
      let gather = hump(g, 0, 0.22) + hump(g, 0.62, 0.86)
      let air = hump(g, 0.18, 0.66)
      pose.scaleY *= 1 - 0.09 * gather + 0.06 * air
      pose.scaleX *= 1 + 0.06 * gather - 0.03 * air
      pose.lift -= 7 * air
      pose.eyeScale = 1 + 0.1 * air
      pose.blink = 1
    case .doubleTake:  // A double take: a glance, back, then wide eyes and marks.
      let glance = hump(g, 0, 0.3)
      pose.gazeX += (side * 0.9 - pose.gazeX) * glance
      pose.yaw += side * 0.25 * glance
      let take = span(g, 0.32, 0.42) * (1 - span(g, 1.05, 1.4))
      let fade = 1 - span(g, 1.05, 1.4)
      pose.eyeScale = g < 0.32 ? 1 : 1 + 0.26 * popIn((g - 0.32) / 0.25) * fade
      pose.gazeX *= 1 - take
      pose.lift -= 2.5 * hump(g, 0.32, 0.6)
      pose.ticks = g < 0.36 ? 0 : popIn((g - 0.36) / 0.3) * (1 - span(g, 0.95, 1.3))
      pose.tickSide = side
      pose.blink = 1
    default: break
    }
    return pose
  }

  /// A short damped "boop" that acknowledges a state change, starting `u` seconds ago.
  static func arrival(_ u: Double) -> Double { u < 0 ? 1 : 1 + 0.07 * exp(-u * 7) * sin(u * 24) }

  /// A completion's double spin with trails, marks popping at the end.
  static func twirl(_ pose: inout Pose, _ u: Double) {
    let s = u / celebration
    pose.yaw = tau * 2 * easeOut(s)
    pose.sweep = pose.yaw
    pose.trails = s < 0.8 ? 1 : (1 - s) / 0.2
    pose.lift += -7 * abs(sin(Double.pi * s * 2)) * (1 - s * 0.4)
    pose.roll += 14 * sin(s * tau * 1.5) * (1 - s)
    pose.scaleY *= 1 - 0.06 * sin(tau * 2 * s) * (1 - s)
    pose.blink = 1
    pose.ticks = s < 0.82 ? 0 : popIn((u - celebration * 0.82) / 0.3)
  }
  /// A completion's other celebration: two hops leaning one way then the other, marks on landing.
  static func cheer(_ pose: inout Pose, _ u: Double, _ side: Double) {
    let first = hump(u, 0.16, 0.56)
    let second = hump(u, 0.68, 1.08)
    let air = first + second
    let gather = hump(u, 0, 0.2) + hump(u, 0.52, 0.72) + hump(u, 1.04, 1.24)
    pose.scaleY *= 1 - 0.1 * gather + 0.07 * air
    pose.scaleX *= 1 + 0.07 * gather - 0.035 * air
    pose.lift -= 8 * air
    pose.roll += side * 9 * (first - second)
    pose.eyeScale = 1 + 0.14 * air
    pose.blink = 1
    pose.ticks = u < 1.1 ? 0 : popIn((u - 1.1) / 0.3)
  }

  /// Where the held prop sits in avatar units, and its tilt in degrees.
  struct PropPlacement: Equatable {
    var x: Double
    var y: Double
    var rotate: Double
  }
  static func propMotion(_ prop: AvatarProp, _ t: Double) -> PropPlacement {
    switch prop {
    case .search:
      PropPlacement(x: 72 + sin(t * 1.6) * 9, y: 70 + sin(t * 3.2) * 2.5, rotate: -8 + sin(t * 1.6) * 6)
    case .computer: PropPlacement(x: 50, y: 88 - abs(sin(t * 9)) * 0.5, rotate: 0)
    case .read: PropPlacement(x: 50, y: 86 + sin(t * 1.4) * 1, rotate: sin(t * 0.7) * 2)
    case .write:
      PropPlacement(x: 74 + sin(t * 7) * 2.5, y: 78 + cos(t * 7) * 1.2 + sin(t * 0.9) * 2, rotate: 0)
    }
  }
  /// The held prop's springy entrance scale, 0 at its first frame and settling at 1.
  static func popIn(_ t: Double) -> Double {
    let x = clamp(t)
    return 1 + 2.2 * pow(x - 1, 3) + 1.2 * pow(x - 1, 2)
  }

  /// Replaces the working scan and spin with a calm pose that watches the prop.
  static func propPose(_ start: Pose, _ prop: AvatarProp, _ t: Double) -> Pose {
    var pose = start
    let motion = propMotion(prop, t)
    // Reading eyes sweep across a line, then hop back to start the next one.
    func line(_ rate: Double) -> Double {
      let u = (t * rate).truncatingRemainder(dividingBy: 1)
      return u < 0.85 ? -0.6 + 1.2 * (u / 0.85) : 0.6 - 1.2 * smoothstep((u - 0.85) / 0.15)
    }
    let b = sin(t * 1.9)
    pose.scaleY *= 1 + 0.014 * b
    pose.scaleX *= 1 - 0.008 * b
    pose.lift = -0.8 * b
    switch prop {
    case .search:
      pose.gazeX = (motion.x - 72) / 12
      pose.gazeY = 0.4
      pose.roll = (motion.x - 72) * 0.25
    case .write:
      pose.gazeX = 0.55 + sin(t * 7) * 0.12
      pose.gazeY = 0.7
      pose.roll = 3
    case .computer, .read:
      pose.gazeX = line(prop == .computer ? 0.7 : 0.4)
      pose.gazeY = 0.85
      pose.lift += prop == .computer ? -abs(sin(t * 9)) * 0.5 : 0
    }
    pose.yaw = pose.gazeX * 0.12
    return pose
  }

  /// The pose at t seconds into `state`. `plan` says which named gestures this bot plays and
  /// when, and the pace of its continuous loops; without one the avatar only runs its loops.
  static func pose(
    _ state: ActivityState, _ t: Double, reduce: Bool, prop: AvatarProp? = nil,
    plan: Plan = soloPlan
  ) -> Pose {
    if reduce || frozenStates.contains(state) { return restingPose }
    let c = motionClock(t, plan)
    let g = plan.gesture
    let pop = plan.boop.map { arrival(t - $0) } ?? 1
    var pose = Pose(scaleX: pop, scaleY: pop, blink: blinkAt(c))
    func breathe(_ rate: Double, _ depth: Double) -> Double {
      let b = sin(c * rate)
      pose.scaleY *= 1 + depth * b
      pose.scaleX *= 1 - depth * 0.6 * b
      return b
    }
    switch state {
    case .idle:
      let b = breathe(1.7, 0.012)
      let w = wander(c)
      // The eyes lead; the head turns and leans after them.
      let lag = wander(c - 0.18)
      pose.lift = -0.6 * b
      pose.roll = sin(c * 0.55) * 1.6 + lag.x * 2.5
      pose.gazeX = w.x
      pose.gazeY = w.y
      pose.yaw = lag.x * 0.2
      return idleGesturePose(pose, t, g)
    case .thinking:
      return thinkPose(pose, t, c, g)
    case .working:
      if let prop { return propPose(pose, prop, c) }
      // The scan eases in, because this bot's scan may enter partway through a sweep.
      let scan = sin(tau * c / workScan) * smoothstep(t / 0.5)
      pose.yaw = 0.6 * scan
      pose.gazeX = 0.5 * scan
      pose.lift = -abs(sin(c * 6.5)) * 1.6
      pose.roll = sin(c * 6.5) * 1.2
      let u = into(g, t, .spin)
      if u >= 0 {
        // The scan hands over to the spin and takes back after it, so a spin can start anywhere.
        let s = u / workSpin
        let keep = 1 - span(u, 0, 0.2) * (1 - span(u, workSpin - 0.2, workSpin))
        pose.sweep = tau * easeInOut(s)
        pose.yaw = pose.sweep + pose.yaw * keep
        pose.gazeX *= keep
        pose.roll *= keep
        pose.trails = sin(Double.pi * s)
        pose.lift = pose.lift * keep - 3 * sin(Double.pi * s)
        pose.blink = 1
      }
    case .waiting:
      let b = breathe(1.1, 0.018)
      pose.lift = 0.8 + 0.8 * b
      pose.roll = sin(c * 0.4) * 2.5
      pose.gazeX = sin(c * 0.35) * 0.4
      pose.gazeY = 0.6
    case .blocked:
      let w = into(g, t, .nudge)
      pose.symbolTilt = w < 0 ? 0 : 9 * sin(w / 0.5 * tau * 2) * (1 - w / 0.5)
    case .done:
      let b = breathe(1.5, 0.012)
      pose.lift = -0.5 * b
      pose.roll = sin(c * 0.7) * 2
      // A celebration may wait its turn; one that never got a turn settles without marks.
      let u = g.map { t - $0.start } ?? -1
      pose.tickSide = g?.side ?? 1
      if let g, u >= 0, u < celebration {
        if g.kind == .cheer { cheer(&pose, u, g.side) } else { twirl(&pose, u) }
      } else if u >= celebration {
        pose.ticks = 1 - span(u, celebration + 0.3, celebration + 0.7)
      }
    case .failed:
      let u = into(g, t, .shake)
      pose.shiftX = u < 0 ? 0 : 3 * sin(u * 42) * (1 - u / 0.45)
      pose.lift = 1.5 * smoothstep(t / 0.3)
      pose.scaleY *= 1 - 0.03 * smoothstep(t / 0.3)
      pose.blink = 1
    case .disconnected, .interrupted, .unknown: break
    }
    return pose
  }

  struct Expression: Equatable {
    /// Eye openness multiplier.
    var open: Double
    /// Degrees each eye leans toward the center; positive reads as worried.
    var tilt: Double
    /// 0 = normal eyes, 1 = closed happy arcs.
    var happy: Double
    /// 0 = the style's own eyes, 1 = small round dots, as when concentrating.
    var dot: Double
  }
  /// Whether `beat` is an idea in its wide-eyed moment at `t`.
  static func ideaBeat(_ beat: Gesture?, at t: Double) -> Bool {
    guard let beat, beat.kind == .idea else { return false }
    return t - beat.start > 0.2 && t - beat.start < 1.1
  }
  static func expression(for state: ActivityState, at t: Double, plan: Plan = soloPlan)
    -> Expression
  {
    switch state {
    case .thinking:
      // Dots while pondering; the idea beat opens them wide again.
      let idea = ideaBeat(plan.gesture, at: t) || ideaBeat(plan.previous, at: t)
      return Expression(
        open: idea ? 1.1 : 1, tilt: 0, happy: 0, dot: idea ? 0 : 1)
    case .working: return Expression(open: 0.82, tilt: 0, happy: 0, dot: 0)
    case .waiting: return Expression(open: 0.36, tilt: 0, happy: 0, dot: 0)
    case .blocked: return Expression(open: 1.1, tilt: 0, happy: 0, dot: 0)
    case .done:
      // Excited until most of the way through a celebration, which may have waited its turn.
      return t < (plan.gesture?.start ?? 0) + celebration * 0.75
        ? Expression(open: 1.1, tilt: 0, happy: 0, dot: 0)
        : Expression(open: 1, tilt: 0, happy: 1, dot: 0)
    case .failed: return Expression(open: 0.62, tilt: 14, happy: 0, dot: 0)
    case .disconnected: return Expression(open: 0.7, tilt: 0, happy: 0, dot: 0)
    case .interrupted: return Expression(open: 0.5, tilt: 0, happy: 0, dot: 0)
    case .unknown: return Expression(open: 1, tilt: 0, happy: 0, dot: 0)
    case .idle: return Expression(open: 1, tilt: 0, happy: 0, dot: 0)
    }
  }
  /// Frame-rate independent approach toward a target expression.
  static func approach(_ current: Expression, _ target: Expression, _ dt: Double) -> Expression {
    let k = 1 - exp(-dt / expressionTime)
    return Expression(
      open: current.open + (target.open - current.open) * k,
      tilt: current.tilt + (target.tilt - current.tilt) * k,
      happy: current.happy + (target.happy - current.happy) * k,
      dot: current.dot + (target.dot - current.dot) * k)
  }
  /// Moments in (from, to) when a state's target expression changes: the done state's switch
  /// to happy eyes, and the wide-eyed moments of the plan's idea beats.
  static func expressionSwitches(
    _ state: ActivityState, from: Double, to: Double, plan: Plan = soloPlan
  ) -> [Double] {
    var edges: [Double] = []
    switch state {
    case .done: edges = [(plan.gesture?.start ?? 0) + celebration * 0.75]
    case .thinking:
      for beat in [plan.previous, plan.gesture] {
        if let beat, beat.kind == .idea { edges += [beat.start + 0.2, beat.start + 1.1] }
      }
    default: break
    }
    return edges.filter { $0 > from && $0 < to }
  }
  /// The closed form of repeatedly applying `approach` from `start` since the state change.
  /// The target holds between its switches, so each stretch approaches its own target. Only
  /// the last few seconds matter, because the approach forgets the start within a second.
  static func expression(
    from start: Expression, toward state: ActivityState, after t: Double, plan: Plan = soloPlan
  ) -> Expression {
    var from = 0.0
    var current = start
    if t > 4 {
      from = t - 4
      current = expression(for: state, at: from, plan: plan)
    }
    for edge in expressionSwitches(state, from: from, to: t, plan: plan) + [t] {
      let target = expression(for: state, at: (from + edge) / 2, plan: plan)
      current = approach(current, target, edge - from)
      from = edge
    }
    return current
  }

  /// How far the body has turned into the blocked exclamation.
  struct Morph: Equatable {
    var bang: Double
  }
  static func morphTarget(_ state: ActivityState) -> Morph {
    Morph(bang: state == .blocked ? 1 : 0)
  }
  static func morph(from start: Morph, toward state: ActivityState, after t: Double) -> Morph {
    let target = morphTarget(state)
    let k = exp(-t / morphTime)
    return Morph(bang: target.bang + (start.bang - target.bang) * k)
  }

  struct Projection: Equatable {
    var x: Double
    var scale: Double
    var visible: Bool
  }
  /// Projects a face feature `dx` units from the face center onto a sphere turned by `yaw`.
  /// Features on the far side report `visible: false`.
  static func project(_ dx: Double, yaw: Double, radius: Double = faceRadius) -> Projection {
    let angle = yaw + asin(clamp(dx / radius, -1, 1))
    let depth = cos(angle)
    return Projection(x: radius * sin(angle), scale: max(depth, 0.02), visible: depth > 0.02)
  }
  /// The eyes' height on the face sphere turned by `pitch`: `y` from the face center, the
  /// vertical squash, and whether they face the viewer. A full turn rolls them over the top.
  struct PitchProjection: Equatable {
    var y: Double
    var scale: Double
    var visible: Bool
  }
  static func pitchEyes(_ pitch: Double, radius: Double = faceRadius) -> PitchProjection {
    let depth = cos(pitch)
    return PitchProjection(y: -radius * sin(pitch), scale: max(depth, 0.02), visible: depth > 0.02)
  }
  /// Where a face's parts sit in one pose, by the rig formulas in src/components/Avatar.tsx. The
  /// eyes sit around the anchor's `cx`, and a glance or turn is scaled to the anchor's `radius`, the
  /// half-width of the part the face sits on, so a narrow rocket's eyes stay on its hull.
  struct FaceRig: Equatable {
    struct Eye: Equatable {
      /// -1 for the eye on the left, 1 for the one on the right.
      var direction: Double
      /// The eye's center in the 0-100 box.
      var x: Double
      var projection: Projection
    }
    var eyeY: Double
    var eyes: [Eye]
    /// The middle of the face as it turns, where the glasses bridge sits.
    var center: Projection
    var centerX: Double
    var roll: PitchProjection
    /// Where the cowboy hat's origin sits, and its size.
    var hatX: Double
    var hatY: Double
    var hatScale: Double
    /// How much tuned eyes shrink, and draw closer, to stay on the part the face sits on. 1 for
    /// every shape at default tuning.
    var fit: Double
  }
  /// Half the width of each eye style at full size. A style this build does not know draws as the pill.
  static func eyeHalfWidth(_ eyes: AvatarEyes) -> Double {
    switch eyes {
    case .oval: 5.5
    case .round: 7.5
    case .visor, .spark: 10
    case .dots: 4.5
    case .sleepy: 8
    case .cat: 7.5
    case .pixel: 6
    case .cyclops: 14
    case .none: 0
    default: 5.5
    }
  }
  static func faceRig(
    _ face: AvatarCatalog.Face, pose: Pose, state: ActivityState, eyes: AvatarEyes = .oval,
    eyeWidth: Double = 1, eyeSpacing: Double = 1
  ) -> FaceRig {
    let reach = face.radius / faceRadius
    // Tuned eyes stop growing at the edge of the part the face sits on. A visor at full width and
    // spacing fits the blob, but on a paint brush it would run past the bristles and be cut off.
    let widest = eyeHalfWidth(eyes) * face.scale * eyeWidth
    let spread = eyes == .cyclops ? 0 : face.spacing / 2 * eyeSpacing
    let fit = widest > 0 ? min(1, (face.radius - 1) / (spread + widest)) : 1
    let eyeOffset = spread * fit
    let center = project(pose.gazeX * 2 * reach, yaw: pose.yaw, radius: face.radius)
    let directions = eyes == .cyclops ? [0.0] : [-1.0, 1.0]
    let eyesList = directions.map { direction in
      let p = project(direction * eyeOffset + pose.gazeX * 4 * reach, yaw: pose.yaw, radius: face.radius)
      return FaceRig.Eye(direction: direction, x: face.cx + p.x, projection: p)
    }
    return FaceRig(
      eyeY: face.cy + pose.gazeY * 3 * reach + (state == .waiting ? 2 * reach : 0), eyes: eyesList,
      center: center, centerX: face.cx + center.x, roll: pitchEyes(pose.pitch, radius: face.radius),
      hatX: face.cx, hatY: face.top + 15 * face.hat, hatScale: face.hat, fit: fit)
  }
  /// Near features look a little larger than far ones as the face turns.
  static func perspective(_ depth: Double) -> Double { 0.86 + 0.14 * depth }
  /// Emphasis marks as start and end points, for drawing a frame without formatting and parsing path text.
  static func tickSegments(level: Double, side: Double, top: Double) -> [(CGPoint, CGPoint)] {
    if level <= 0.01 { return [] }
    let cx = 50 + side * 34
    let cy = max(top, 4) + 8
    let r0 = 6 + 3 * level
    let r1 = r0 + 9 * level
    return [-84.0, -52, -20].map { degrees in
      let a = degrees * Double.pi / 180
      let dx = cos(a) * side
      let dy = sin(a)
      return (CGPoint(x: cx + dx * r0, y: cy + dy * r0), CGPoint(x: cx + dx * r1, y: cy + dy * r1))
    }
  }
  /// The marks as one path of three strokes.
  static func tickPath(level: Double, side: Double, top: Double) -> Path {
    Path { path in
      for (start, end) in tickSegments(level: level, side: side, top: top) {
        path.move(to: start)
        path.addLine(to: end)
      }
    }
  }

  /// Splits a trail segment on a tilted orbit into the arcs behind and in front of the body,
  /// so trails wrap around the avatar instead of floating on top of it.
  static func orbitArcs(
    head: Double, length: Double, rx: Double, ry: Double, tilt: Double, cx: Double = 50,
    cy: Double = 52
  ) -> (back: [[CGPoint]], front: [[CGPoint]]) {
    let cosT = cos(tilt)
    let sinT = sin(tilt)
    var back: [[CGPoint]] = []
    var front: [[CGPoint]] = []
    var run: [CGPoint] = []
    var runFront: Bool?
    func flush() {
      if run.count > 1 {
        if runFront == true { front.append(run) } else { back.append(run) }
      }
      run = []
    }
    let steps = 16
    for i in 0...steps {
      let psi = head - length + length * Double(i) / Double(steps)
      let lx = rx * cos(psi)
      let ly = ry * sin(psi)
      let point = CGPoint(x: cx + lx * cosT - ly * sinT, y: cy + lx * sinT + ly * cosT)
      let isFront = sin(psi) >= 0
      if let current = runFront, current != isFront {
        let last = run.last
        flush()
        if let last { run.append(last) }
      }
      runFront = isFront
      run.append(point)
    }
    flush()
    return (back, front)
  }

  static func rgb(_ color: String) -> (Int, Int, Int)? {
    ColorMath.parseHex(color, requireHash: false)
  }
  static func luminance(_ color: String) -> Double? {
    ColorMath.relativeLuminance(color, requireHash: false)
  }
  static func contrast(_ a: Double, _ b: Double) -> Double {
    ColorMath.contrast(a, b)
  }
  /// Readable eye color for any body color, including custom picks. Eyes are cream cutouts while
  /// cream holds at least 2:1 against the body, which every palette color does; otherwise the
  /// stronger of cream and dark ink wins.
  static func faceInk(_ color: String) -> String {
    let light = "#fff9ee"
    let dark = "#2b201b"
    guard let body = luminance(color) else { return light }
    func score(_ ink: String) -> Double { contrast(body, luminance(ink) ?? 0) }
    return score(light) >= 2 || score(light) >= score(dark) ? light : dark
  }
  /// Very light bodies get a soft edge so they keep their shape on the light theme's cream surface.
  static func bodyEdge(_ color: String) -> String? {
    guard let body = luminance(color), body > 0.7 else { return nil }
    return tint(color, -0.16)
  }
  /// Mixes a hex color toward white (positive) or black (negative).
  static func tint(_ color: String, _ amount: Double) -> String {
    let hex = color.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard hex.count == 6, let value = rgb(hex) else { return color }
    let (r, g, b) = value
    let target = amount > 0 ? 255.0 : 0
    func mix(_ c: Int) -> String {
      String(format: "%02x", Int((Double(c) + (target - Double(c)) * abs(amount)).rounded()))
    }
    return "#\(mix(r))\(mix(g))\(mix(b))"
  }

  /// Everything captured at a state change. Later frames are closed-form functions of this.
  struct Snapshot: Equatable {
    var state: ActivityState
    var since: Date
    var expression: Expression
    var morph: Morph
    /// Residual trails from the previous state keep sweeping while this one settles in.
    var carry = 0.0
    var carrySweep = 0.0
    /// Whether `since` marks a state change rather than the view appearing.
    var entered = false
    static func entering(_ state: ActivityState, at date: Date) -> Snapshot {
      Snapshot(
        state: state, since: date, expression: AvatarMotion.expression(for: state, at: 0),
        morph: AvatarMotion.morphTarget(state))
    }
  }
  struct Frame {
    var t: Double
    /// The bot's own loop clock, which also drives a held prop.
    var clock = 0.0
    var pose: Pose
    var expression: Expression
    var morph: Morph
    var trailLevel: Double
    var sweep: Double
    /// The prop held in this frame. Only a working avatar holds one.
    var prop: AvatarProp? = nil
    /// Seconds since the prop last changed, which drives its pop-in. Still avatars report 1.
    var propAge = 1.0
    /// Whether this frame was computed in a still / frozen state.
    var still = false
    /// Elapsed seconds into an active tap-to-boop interaction, or nil when not booping.
    var boopAge: Double? = nil
  }
  /// `prop` is the tool the caller wants held and `propSince` when it last changed. `cue` comes
  /// from `AvatarConductor`; without one the avatar counts from its own state change and plays
  /// no named gestures.
  static func frame(
    _ snapshot: Snapshot, at date: Date, still: Bool, prop: AvatarProp? = nil,
    propSince: Date = .distantPast, cue: Cue? = nil, vibe: AvatarVibe? = nil,
    boopAge: Double? = nil
  ) -> Frame {
    let state = snapshot.state
    let held = state == .working ? prop : nil
    let effectiveStill = still || AvatarStyle.vibeConfig(vibe).still
    if effectiveStill {
      return Frame(
        t: 0, pose: restingPose, expression: expression(for: state, at: .infinity),
        morph: morphTarget(state), trailLevel: 0, sweep: 0, prop: held, still: true, boopAge: nil)
    }
    let since = cue?.since ?? snapshot.since.timeIntervalSinceReferenceDate
    var plan = cue?.plan ?? soloPlan
    plan.tempo = vibeTempo(plan.tempo, vibe: vibe)
    let t = max(0, date.timeIntervalSinceReferenceDate - since)
    let rawPose = self.pose(state, t, reduce: false, prop: held, plan: plan)
    var pose = applyVibePose(rawPose, vibe: vibe)
    let boop = boopScale(boopAge)
    pose.scaleX *= boop.scaleX
    pose.scaleY *= boop.scaleY
    pose.lift += boop.lift
    let carry = snapshot.carry * (1 - smoothstep(t / 0.6))
    return Frame(
      t: t, clock: motionClock(t, plan), pose: pose,
      expression: expression(from: snapshot.expression, toward: state, after: t, plan: plan),
      morph: morph(from: snapshot.morph, toward: state, after: t),
      trailLevel: max(rawPose.trails, carry),
      sweep: rawPose.trails >= carry ? rawPose.sweep : snapshot.carrySweep + t * 7,
      prop: held, propAge: max(0, date.timeIntervalSince(propSince)),
      still: false, boopAge: boopAge)
  }
  static func next(
    _ snapshot: Snapshot, to state: ActivityState, at date: Date, still: Bool,
    prop: AvatarProp? = nil, cue: Cue? = nil
  ) -> Snapshot {
    let current = frame(snapshot, at: date, still: still, prop: prop, cue: cue)
    return Snapshot(
      state: state, since: date, expression: current.expression, morph: current.morph,
      carry: current.trailLevel, carrySweep: current.sweep, entered: true)
  }
}
