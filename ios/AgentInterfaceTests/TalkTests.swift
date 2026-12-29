import XCTest

@testable import AgentInterface

/// Records what the tool loop asks of its host, and answers asks from a queue the test sets.
@MainActor private final class LoopHost: TalkLoopHost {
  var sent: [[String: Any]] = []
  var phases: [TalkPhase] = []
  var shown: [TalkCaptions] = []
  var problems: [String] = []
  var asks: [(id: String, request: String)] = []
  /// The progress lines the loop reported as heard with each ask.
  var heardWithAsk: [[String]] = []
  var answers: [Result<TalkAnswer, Error>] = []
  var activity_ = 0
  private var ids = 0
  func send(_ event: [String: Any]) { sent.append(event) }
  func ask(requestId: String, request: String, heard: [String]) async throws -> TalkAnswer {
    asks.append((requestId, request))
    heardWithAsk.append(heard)
    guard !answers.isEmpty else { throw Refused() }
    return try answers.removeFirst().get()
  }
  func phase(_ phase: TalkPhase) { phases.append(phase) }
  func captions(_ captions: TalkCaptions) { shown.append(captions) }
  func activity() { activity_ += 1 }
  func problem(_ message: String) { problems.append(message) }
  func newId() -> String { ids += 1; return "00000000-0000-4000-8000-00000000000\(ids)" }
  var types: [String] { sent.map { $0["type"] as? String ?? "" } }
  /// The text of each conversation item sent, function outputs and system notes alike.
  var items: [String] {
    sent.compactMap { event in
      guard let item = event["item"] as? [String: Any] else { return nil }
      if let output = item["output"] as? String { return output }
      return ((item["content"] as? [[String: Any]])?.first?["text"] as? String)
    }
  }
}

private struct Refused: LocalizedError { var errorDescription: String? { "Talk is not allowed here." } }

@MainActor final class TalkLoopTests: XCTestCase {
  private func loop(_ host: LoopHost, sleeps: @escaping (Duration) async throws -> Void = { _ in }) -> TalkLoop {
    TalkLoop(host: host, name: "Ranch", sleep: sleeps)
  }
  private func call(_ arguments: String, id: String = "call-1", name: String = TalkLoop.tool) -> [String: Any] {
    ["type": "response.function_call_arguments.done", "name": name, "call_id": id, "arguments": arguments]
  }

  func testUnknownTalkStateDecodesAsWorkingAndNonFinal() throws {
    let answer = try JSONDecoder().decode(TalkAnswer.self, from: Data(#"{"state":"future"}"#.utf8))
    XCTAssertEqual(answer.state, .working)
    XCTAssertFalse(answer.state.final)
    let done = try JSONDecoder().decode(TalkAnswer.self, from: Data(#"{"state":"done","text":"Ready"}"#.utf8))
    XCTAssertEqual(done.state, .done)
    XCTAssertTrue(done.state.final)
  }

  func testAResponseRequestedWhileOneIsActiveWaitsForItToEnd() {
    let host = LoopHost(), loop = loop(host)
    loop.respond()
    loop.respond()
    XCTAssertEqual(host.types, ["response.create"], "A second response.create while one is active would fail")
    loop.handle(["type": "response.done"])
    XCTAssertEqual(host.types, ["response.create", "response.create"])
  }

  func testARaceWithTheServersOwnResponseQueuesInsteadOfShowingAProblem() {
    let host = LoopHost(), loop = loop(host)
    loop.handle(["type": "response.created"])
    loop.handle(["type": "error", "error": ["code": "conversation_already_has_active_response", "message": "busy"]])
    loop.handle(["type": "error", "error": ["code": "response_cancel_not_active", "message": "nothing to cancel"]])
    XCTAssertTrue(host.problems.isEmpty)
    loop.handle(["type": "response.done"])
    XCTAssertEqual(host.types, ["response.create"], "The queued response goes once the active one ends")
    loop.handle(["type": "error", "error": ["code": "server_error", "message": "The voice model failed."]])
    XCTAssertEqual(host.problems, ["The voice model failed."])
  }

  func testCaptionsKeepTheLatestWordsFromEachSide() {
    let host = LoopHost(), loop = loop(host)
    loop.handle(["type": "conversation.item.input_audio_transcription.completed", "transcript": "  Is the gate shut? "])
    loop.handle(["type": "response.output_audio_transcript.delta", "delta": "Let me "])
    loop.handle(["type": "response.output_audio_transcript.delta", "delta": "check."])
    XCTAssertEqual(host.shown.last, TalkCaptions(you: "Is the gate shut?", assistant: "Let me check."))
    XCTAssertEqual(host.phases.last, .speaking)
    loop.handle(["type": "response.output_audio_transcript.done", "transcript": "Let me check."])
    // A new response starts a new caption instead of running on from the last.
    loop.handle(["type": "response.output_audio_transcript.delta", "delta": "It is shut."])
    XCTAssertEqual(host.shown.last?.assistant, "It is shut.")
  }

  func testASpokenRequestIsAskedOnceAndItsAnswerSpoken() async throws {
    let host = LoopHost(), loop = loop(host)
    host.answers = [.success(TalkAnswer(state: .done, text: "The gate is shut."))]
    loop.handle(call(#"{"request":" Is the gate shut? "}"#))
    try await until { host.types.contains("conversation.item.create") }
    XCTAssertEqual(host.asks.map(\.request), ["Is the gate shut?"])
    XCTAssertEqual(host.items, ["Ranch answered: The gate is shut."])
    XCTAssertEqual((host.sent.first?["item"] as? [String: Any])?["call_id"] as? String, "call-1")
    XCTAssertEqual(host.types.last, "response.create")
    XCTAssertEqual(host.phases.first, .working)
  }

  func testAnEmptyOrUnreadableRequestIsNeverSent() async throws {
    for arguments in ["not json", #"{"request":"   "}"#, #"{"other":"x"}"#] {
      let host = LoopHost(), loop = loop(host)
      loop.handle(call(arguments))
      try await until { !host.items.isEmpty }
      XCTAssertTrue(host.asks.isEmpty, arguments)
      XCTAssertEqual(host.items, ["No request was given. Ask the person what they need."], arguments)
    }
  }

  func testAnotherToolIsRefusedWithoutAsking() {
    let host = LoopHost(), loop = loop(host)
    loop.handle(call(#"{"request":"x"}"#, name: "search_web"))
    XCTAssertTrue(host.asks.isEmpty)
    XCTAssertEqual(host.items, ["That tool is not available. Answer without it."])
  }

  func testWorkStillRunningIsFollowedWithTheSameRequestIdUntilItEnds() async throws {
    let host = LoopHost()
    var pauses: [Duration] = []
    let loop = loop(host, sleeps: { pauses.append($0) })
    host.answers = [.success(TalkAnswer(state: .working)), .success(TalkAnswer(state: .working)),
      .success(TalkAnswer(state: .needsApproval, text: "Delete the logs")), .success(TalkAnswer(state: .done, text: "Done."))]
    loop.handle(call(#"{"request":"Clean up the logs"}"#))
    try await until { host.asks.count == 4 && host.items.count == 3 }
    XCTAssertEqual(Set(host.asks.map(\.id)).count, 1, "Following never sends the request again under a new ID")
    XCTAssertEqual(pauses, [TalkLoop.follow, TalkLoop.follow, TalkLoop.decisionFollow])
    XCTAssertEqual(host.items[0], "Ranch is still working on it. Tell the person the answer will follow, then wait.")
    XCTAssertTrue(host.items[1].contains("waiting for an approval on screen: Delete the logs"), host.items[1])
    XCTAssertTrue(host.items[2].hasSuffix("Ranch answered: Done. Tell the person now, briefly."), host.items[2])
    XCTAssertEqual(host.items.count, 3, "A repeated working state is not announced again")
  }

  func testAFailureBeforeAnAnswerAnswersTheCallAndAfterOneIsSaidSeparately() async throws {
    let first = LoopHost(), loop1 = loop(first)
    first.answers = [.failure(Refused())]
    loop1.handle(call(#"{"request":"x"}"#))
    try await until { !first.items.isEmpty }
    XCTAssertEqual((first.sent.first?["item"] as? [String: Any])?["type"] as? String, "function_call_output")
    XCTAssertTrue(first.items[0].contains("could not reach Ranch: Talk is not allowed here."), first.items[0])

    let second = LoopHost(), loop2 = loop(second)
    second.answers = [.success(TalkAnswer(state: .working)), .failure(Refused())]
    loop2.handle(call(#"{"request":"x"}"#))
    try await until { second.items.count == 2 }
    let note = second.sent.compactMap { $0["item"] as? [String: Any] }.last
    XCTAssertEqual(note?["type"] as? String, "message", "A call is answered once; a later failure is a new message")
    XCTAssertEqual(note?["role"] as? String, "system")
  }

  private func line(_ id: String, _ text: String) -> Result<TalkAnswer, Error> {
    .success(TalkAnswer(state: .working, progress: TalkProgress(ids: [id], text: text)))
  }
  private func creates(_ host: LoopHost) -> Int { host.types.filter { $0 == "response.create" }.count }

  func testTheFirstProgressLineAnswersTheCallAndFollowUpsReportItHeard() async throws {
    let host = LoopHost(), loop = loop(host)
    host.answers = [line("n1", "Checking the forecast."), .success(TalkAnswer(state: .done, text: "Sunny."))]
    loop.handle(call(#"{"request":"Weather?"}"#))
    try await until { host.asks.count == 2 && host.items.count == 2 }
    XCTAssertEqual(host.heardWithAsk, [[], ["n1"]], "The server leaves out a line this app already said")
    XCTAssertEqual((host.sent.first?["item"] as? [String: Any])?["type"] as? String, "function_call_output")
    XCTAssertTrue(host.items[0].contains("Checking the forecast."), host.items[0])
    XCTAssertFalse(host.items[0].contains("still working"))
    XCTAssertTrue(host.items[1].hasSuffix("Ranch answered: Sunny. Tell the person now, briefly."), host.items[1])
  }

  /// Pauses return at once for the first `free` asks and then wait, so a test can look at a loop that is still following.
  private func gated(_ free: Int) -> (Duration) async throws -> Void {
    var pauses = 0
    return { _ in
      pauses += 1
      // Timer: stands in for the follow-up pause, held past the test so the loop is still following; dispose cancels it.
      if pauses > free { try await Task.sleep(for: .seconds(60)) }
    }
  }

  func testALaterLineIsSaidOnceWhenTheVoiceIsFreeAndHeldWhenItIsNot() async throws {
    let host = LoopHost(), loop = loop(host, sleeps: gated(2))
    host.answers = [line("n1", "Checking the forecast."), line("n2", "Now the radar."), .success(TalkAnswer(state: .working))]
    loop.handle(call(#"{"request":"Weather?"}"#))
    try await until { host.asks.count == 3 }
    // The first line was still being said when the second arrived, so it waits for that response to end.
    XCTAssertEqual(host.items.count, 1)
    XCTAssertEqual(creates(host), 1)
    loop.handle(["type": "response.done"])
    XCTAssertEqual(host.items.count, 2)
    XCTAssertTrue(host.items[1].contains("Now the radar."), host.items[1])
    XCTAssertEqual(creates(host), 2, "One response at a time")
    XCTAssertEqual(host.heardWithAsk, [[], ["n1"], ["n1", "n2"]])
    loop.dispose()
  }

  func testTheAnswerIsSpokenAloneWhenItArrivesBeforeAHeldLine() async throws {
    let host = LoopHost(), loop = loop(host)
    host.answers = [line("n1", "Checking the forecast."), line("n2", "Now the radar."), .success(TalkAnswer(state: .done, text: "Sunny, 75."))]
    loop.handle(call(#"{"request":"Weather?"}"#))
    try await until { host.asks.count == 3 }
    loop.handle(["type": "response.done"])
    loop.handle(["type": "response.done"])
    let said = host.items.joined(separator: "\n")
    XCTAssertTrue(said.contains("Sunny, 75."), said)
    XCTAssertFalse(said.contains("Now the radar."), "The answer drops a line that is only old news")
  }

  func testDisposingNeverSpeaksAHeldLine() async throws {
    let host = LoopHost(), loop = loop(host, sleeps: gated(1))
    host.answers = [line("n1", "Checking the forecast."), line("n2", "Now the radar.")]
    loop.handle(call(#"{"request":"Weather?"}"#))
    try await until { host.asks.count == 2 }
    loop.dispose()
    loop.handle(["type": "response.done"])
    XCTAssertEqual(host.items.count, 1)
  }

  func testWhatWasHeardIsSharedBetweenRequestsAndBoundedToTheNewest() async throws {
    let host = LoopHost(), loop = loop(host, sleeps: gated(1))
    host.answers = [line("n1", "Checking."), .success(TalkAnswer(state: .done, text: "Sunny.")), .success(TalkAnswer(state: .working))]
    loop.handle(call(#"{"request":"Weather today?"}"#))
    try await until { host.asks.count == 2 }
    loop.handle(call(#"{"request":"And tomorrow?"}"#, id: "call-2"))
    try await until { host.asks.count == 3 }
    XCTAssertEqual(host.heardWithAsk[2], ["n1"], "A line of a shared run is said once, not once per request")
    loop.dispose()

    let big = LoopHost(), bigLoop = self.loop(big, sleeps: gated(1))
    let ids = (0..<600).map { "n\($0)" }
    big.answers = [.success(TalkAnswer(state: .working, progress: TalkProgress(ids: ids, text: "Checking."))), .success(TalkAnswer(state: .working))]
    bigLoop.handle(call(#"{"request":"Weather?"}"#))
    try await until { big.asks.count == 2 }
    XCTAssertEqual(big.heardWithAsk[1].count, TalkLoop.maxHeard)
    XCTAssertEqual(big.heardWithAsk[1].first, "n100")
    XCTAssertEqual(big.heardWithAsk[1].last, "n599")
    bigLoop.dispose()
  }

  func testDisposingStopsFollowingWithoutAnotherWord() async throws {
    let host = LoopHost()
    let gate = AsyncStream<Void>.makeStream()
    let loop = loop(host, sleeps: { _ in for await _ in gate.stream { return } })
    host.answers = [.success(TalkAnswer(state: .working)), .success(TalkAnswer(state: .done, text: "late"))]
    loop.handle(call(#"{"request":"x"}"#))
    try await until { host.items.count == 1 }
    loop.dispose()
    gate.continuation.yield()
    gate.continuation.finish()
    // An absence check: nothing may be sent after Talk ended.
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertEqual(host.items.count, 1)
    XCTAssertEqual(host.asks.count, 1)
  }
}

final class TalkPlaybackTests: XCTestCase {
  func testAnItemQueuedBehindAnotherLeavesTheFirstToBeCutWhereItPlays() {
    var ledger = TalkPlaybackLedger()
    // A filler plays from 0 to 24,000 (one second); the answer queues behind it.
    ledger.schedule(item: "filler", frames: 24_000, at: 0)
    ledger.schedule(item: "answer", frames: 48_000, at: 12_000)
    XCTAssertEqual(ledger.unheard(at: 18_000), [.init(item: "filler", milliseconds: 750), .init(item: "answer", milliseconds: 0)],
      "The filler is cut where it plays, and the answer never reached is cut to nothing")
    XCTAssertEqual(ledger.unheard(at: 36_000), [.init(item: "answer", milliseconds: 500)])
    XCTAssertEqual(ledger.unheard(at: 72_000), [], "Finished audio needs no truncation")
  }

  func testARecoveryLookingBackStillFindsAnItemThatJustFinished() {
    var ledger = TalkPlaybackLedger()
    // A ends at 1.00 s; B arrives at 1.05 s; a recovery then looks back to 0.90 s.
    ledger.schedule(item: "a", frames: 24_000, at: 0)
    ledger.schedule(item: "b", frames: 24_000, at: 25_200)
    XCTAssertEqual(ledger.unheard(at: 21_600), [.init(item: "a", milliseconds: 900), .init(item: "b", milliseconds: 0)])
    // Long after A finished, scheduling more of B lets A go.
    ledger.schedule(item: "b", frames: 24_000, at: 74_400)
    XCTAssertEqual(ledger.unheard(at: 21_600).map(\.item), ["b"])
  }

  func testSilenceWhileThePlayerRanDryIsNotHeard() {
    var ledger = TalkPlaybackLedger()
    // 100 ms of one item, a 900 ms stall, then 100 ms more of the same item.
    ledger.schedule(item: "a", frames: 2_400, at: 0)
    ledger.schedule(item: "a", frames: 2_400, at: 24_000)
    XCTAssertEqual(ledger.unheard(at: 25_200), [.init(item: "a", milliseconds: 150)])
    ledger.reset()
    XCTAssertEqual(ledger.unheard(at: 25_200), [])
  }

  func testPCMBecomesFloatsLittleEndian() {
    let samples: [Int16] = [0, 16_384, -32_768, 32_767]
    let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
    XCTAssertEqual(TalkPCM.floats(data), [0, 0.5, -1, Float(32_767) / 32_768])
    XCTAssertEqual(TalkPCM.floats(Data([1])), [], "A half sample is dropped")
  }

  @MainActor func testTheSocketSendsOnlyTheSecretToOpenAI() {
    let request = RealtimeSocket.request(secret: "ek_test", model: "gpt-realtime-2.1")
    XCTAssertEqual(request.url?.absoluteString, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1")
    XCTAssertEqual(request.allHTTPHeaderFields, ["Authorization": "Bearer ek_test"])
    let grok = RealtimeSocket.request(secret: "xai_test", model: "grok-voice-latest", wsUrl: "wss://api.x.ai/v1/realtime?model=grok-voice-latest", provider: "xai")
    XCTAssertEqual(grok.url?.absoluteString, "wss://api.x.ai/v1/realtime?model=grok-voice-latest")
    XCTAssertEqual(grok.allHTTPHeaderFields, ["Authorization": "Bearer xai_test"])
  }
}

/// A Realtime connection the test drives.
@MainActor private final class FakeSocket: TalkTransport {
  var opened: (secret: String, model: String)?
  var sent: [[String: Any]] = []
  var closes = 0
  private var event: (@MainActor (String) -> Void)?
  private var closed: (@MainActor (String) -> Void)?
  func open(secret: String, model: String, event: @escaping @MainActor (String) -> Void, closed: @escaping @MainActor (String) -> Void) {
    opened = (secret, model); self.event = event; self.closed = closed
  }
  func send(_ text: String) {
    if let value = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] { sent.append(value) }
  }
  func close() { closes += 1 }
  func emit(_ value: [String: Any]) { event?(String(data: try! JSONSerialization.data(withJSONObject: value), encoding: .utf8)!) }
  func drop(_ message: String) { closed?(message) }
}

@MainActor private final class FakeAudio: TalkAudioIO {
  var starts = 0, stops = 0
  var played: [(Data, String)] = []
  var muted: Bool?
  var heard: [TalkPlaybackLedger.Heard] = []
  var chunk: (@Sendable (Data) -> Void)?
  var failed: (@MainActor (String) -> Void)?
  var cut: (@MainActor ([TalkPlaybackLedger.Heard]) -> Void)?
  var refuse: Error?
  func start(chunk: @escaping @Sendable (Data) -> Void, failed: @escaping @MainActor (String) -> Void,
    cut: @escaping @MainActor ([TalkPlaybackLedger.Heard]) -> Void) throws {
    if let refuse { throw refuse }
    starts += 1; self.chunk = chunk; self.failed = failed; self.cut = cut
  }
  func play(_ pcm: Data, item: String) { played.append((pcm, item)) }
  func interrupt() -> [TalkPlaybackLedger.Heard] { defer { heard = [] }; return heard }
  func setMuted(_ muted: Bool) { self.muted = muted }
  func stop() { stops += 1 }
}

@MainActor final class TalkControllerTests: XCTestCase {
  nonisolated private static let session = #"{"clientSecret":"ek_fixture","expiresAt":1790000000,"model":"gpt-realtime-2.1","voice":"cedar"}"#

  override func setUp() async throws { MicrophoneOwnership.shared.owner = nil }
  override func tearDown() async throws { MicrophoneOwnership.shared.owner = nil }

  private func talk(_ server: FakeServer, socket: FakeSocket, audio: FakeAudio, allowed: Bool = true,
    // A production timer sleeps here; a test that drives the clock replaces it.
    clock: @escaping () -> Date = Date.init, sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) -> TalkController {
    let talk = TalkController()
    talk.api = server.api()
    talk.botId = "ranch hand"
    talk.botName = "Ranch"
    talk.makeTransport = { socket }
    talk.makeAudio = { audio }
    talk.permission = { allowed }
    talk.now = clock
    talk.sleep = sleep
    return talk
  }

  func testStartMintsASessionOpensTheVoiceAndOnlyThenTheMicrophone() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    XCTAssertEqual(talk.status, .connecting)
    XCTAssertNotNil(MicrophoneOwnership.shared.owner, "Talk owns the microphone, so recording and read aloud wait")
    try await until { socket.opened != nil }
    XCTAssertEqual(server.lastRequest?.url?.absoluteString.hasSuffix("/api/bots/ranch%20hand/talk/session"), true, "The assistant's ID is one escaped path segment")
    XCTAssertEqual(server.lastRequest?.httpMethod, "POST")
    XCTAssertEqual(socket.opened?.secret, "ek_fixture")
    XCTAssertEqual(socket.opened?.model, "gpt-realtime-2.1")
    XCTAssertEqual(audio.starts, 0, "No audio goes out before the voice session exists")
    socket.emit(["type": "session.created"])
    XCTAssertEqual(audio.starts, 1)
    XCTAssertEqual(talk.status, .live(.listening))
    audio.chunk?(Data([1, 0, 2, 0]))
    try await until { !socket.sent.isEmpty }
    XCTAssertEqual(socket.sent.first?["type"] as? String, "input_audio_buffer.append")
    XCTAssertEqual(socket.sent.first?["audio"] as? String, Data([1, 0, 2, 0]).base64EncodedString())
  }

  func testTheVoiceIsPlayedAndInterruptedSpeechIsTruncatedToWhatWasHeard() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    socket.emit(["type": "response.output_audio.delta", "item_id": "item-7", "delta": Data([0, 64]).base64EncodedString()])
    XCTAssertEqual(audio.played.first?.1, "item-7")
    XCTAssertEqual(audio.played.first?.0, Data([0, 64]))
    audio.heard = [.init(item: "item-7", milliseconds: 1_250), .init(item: "item-8", milliseconds: 0)]
    socket.emit(["type": "input_audio_buffer.speech_started"])
    let truncates = socket.sent.filter { $0["type"] as? String == "conversation.item.truncate" }
    XCTAssertEqual(truncates.map { $0["item_id"] as? String }, ["item-7", "item-8"], "A queued item the person never reached is cut too")
    XCTAssertEqual(truncates.map { $0["audio_end_ms"] as? Int }, [1_250, 0])
    XCTAssertEqual(truncates.first?["content_index"] as? Int, 0)
    // Speech with nothing playing truncates nothing.
    socket.emit(["type": "input_audio_buffer.speech_started"])
    XCTAssertEqual(socket.sent.filter { $0["type"] as? String == "conversation.item.truncate" }.count, 2)
    // Audio still arriving for an interrupted item is dropped, not played after the gap.
    socket.emit(["type": "response.output_audio.delta", "item_id": "item-7", "delta": Data([0, 1]).base64EncodedString()])
    XCTAssertEqual(audio.played.count, 1)
    // A headset change that dropped queued voice tells the model what was heard, cancels the
    // response still generating it, and Talk goes on.
    socket.emit(["type": "response.created", "response": ["id": "resp-9"]])
    socket.emit(["type": "response.output_audio.delta", "response_id": "resp-9", "item_id": "item-9", "delta": Data([0, 3]).base64EncodedString()])
    audio.cut?([.init(item: "item-9", milliseconds: 400)])
    let cut = socket.sent.last { $0["type"] as? String == "conversation.item.truncate" }
    XCTAssertEqual(cut?["item_id"] as? String, "item-9")
    XCTAssertEqual(cut?["audio_end_ms"] as? Int, 400)
    XCTAssertEqual(socket.sent.last?["type"] as? String, "response.cancel")
    XCTAssertEqual(socket.sent.last?["response_id"] as? String, "resp-9")
    socket.emit(["type": "response.output_audio.delta", "response_id": "resp-9", "item_id": "item-9", "delta": Data([0, 2]).base64EncodedString()])
    XCTAssertEqual(audio.played.count, 2, "The cut item's later audio never plays")
    XCTAssertTrue(talk.live)
  }

  func testAHeadsetCutCancelsOnlyTheResponseItCut() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    // A finished generating while its audio still plays; B, the answer, has started.
    socket.emit(["type": "response.created", "response": ["id": "resp-a"]])
    socket.emit(["type": "response.output_audio.delta", "response_id": "resp-a", "item_id": "item-a", "delta": Data([0, 1]).base64EncodedString()])
    socket.emit(["type": "response.done", "response": ["id": "resp-a"]])
    socket.emit(["type": "response.created", "response": ["id": "resp-b"]])
    audio.cut?([.init(item: "item-a", milliseconds: 300)])
    XCTAssertEqual(socket.sent.last?["type"] as? String, "conversation.item.truncate")
    XCTAssertFalse(socket.sent.contains { $0["type"] as? String == "response.cancel" }, "The answer under way is not cancelled")
    XCTAssertTrue(talk.live)
  }

  func testMuteAndEndReleaseEverything() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    talk.toggleMute()
    XCTAssertEqual(audio.muted, true)
    XCTAssertTrue(talk.muted)
    talk.end()
    XCTAssertEqual(talk.status, .idle)
    XCTAssertFalse(talk.muted)
    XCTAssertEqual(socket.closes, 1)
    XCTAssertEqual(audio.stops, 1)
    XCTAssertNil(MicrophoneOwnership.shared.owner)
    // A late event from the ended run changes nothing.
    socket.emit(["type": "response.created"])
    XCTAssertEqual(talk.status, .idle)
  }

  func testEachRefusalSaysWhyAndHoldsNothing() async throws {
    let denied = FakeServer { _ in .init(body: Self.session) }, socket = FakeSocket(), audio = FakeAudio()
    let first = talk(denied, socket: socket, audio: audio, allowed: false)
    first.start()
    try await until { first.status == .idle }
    XCTAssertEqual(first.error, "Microphone permission was denied. Allow it in iOS Settings, then start Talk again.")
    XCTAssertTrue(denied.requests.isEmpty, "No session is minted without the microphone")
    XCTAssertNil(MicrophoneOwnership.shared.owner)

    let signedOut = FakeServer { _ in .init(status: 409, body: #"{"error":"Sign in to ChatGPT to use live Talk."}"#) }
    let second = talk(signedOut, socket: socket, audio: audio)
    second.start()
    try await until { second.status == .idle }
    XCTAssertEqual(second.error, "Sign in to ChatGPT to use live Talk.")
    XCTAssertNil(socket.opened)

    let server = FakeServer { _ in .init(body: Self.session) }
    let broken = FakeAudio(); broken.refuse = APIError(message: "No microphone was found. Connect one, then start Talk again.", status: 0)
    let third = talk(server, socket: socket, audio: broken)
    third.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    XCTAssertEqual(third.error, "No microphone was found. Connect one, then start Talk again.")
    XCTAssertEqual(third.status, .idle)
    XCTAssertGreaterThan(socket.closes, 0)
    XCTAssertNil(MicrophoneOwnership.shared.owner)
  }

  func testADroppedConnectionOrLostAudioEndsTalkWithItsReason() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    socket.drop("The voice connection closed. Start Talk again.")
    XCTAssertEqual(talk.status, .idle)
    XCTAssertEqual(talk.error, "The voice connection closed. Start Talk again.")

    socket.opened = nil
    talk.start()
    try await until { socket.opened != nil }
    socket.emit(["type": "session.created"])
    audio.failed?("Talk ended when another app took the audio.")
    XCTAssertEqual(talk.status, .idle)
    XCTAssertEqual(talk.error, "Talk ended when another app took the audio.")
  }

  func testEndingWhileTheSessionIsMintedNeverOpensTheVoice() async throws {
    let server = FakeServer { _ in .init(body: Self.session) }
    let release = server.hold(path: "/api/bots/ranch hand/talk/session")
    let socket = FakeSocket(), audio = FakeAudio()
    let talk = talk(server, socket: socket, audio: audio)
    talk.start()
    try await until { !server.requests.isEmpty }
    talk.end()
    release()
    // An absence check: the stale session must not open a connection.
    try await Task.sleep(for: .milliseconds(200))
    XCTAssertNil(socket.opened)
    XCTAssertEqual(talk.status, .idle)
  }

  func testQuietAndLongTalksEndByThemselves() async throws {
    for (quiet, notice) in [(true, "Talk ended after five quiet minutes."), (false, "Talk ended after 30 minutes. Start it again to keep talking.")] {
      let server = FakeServer { _ in .init(body: Self.session) }
      let socket = FakeSocket(), audio = FakeAudio()
      var clock = Date(timeIntervalSince1970: 1_800_000_000)
      let ticks = AsyncStream<Void>.makeStream()
      let talk = talk(server, socket: socket, audio: audio, clock: { clock }, sleep: { _ in
        for await _ in ticks.stream { return }
        throw CancellationError()
      })
      talk.start()
      try await until { socket.opened != nil }
      socket.emit(["type": "session.created"])
      if !quiet {
        // Speaking every few minutes keeps it open until the hard limit.
        for _ in 0..<7 {
          clock += 4 * 60
          socket.emit(["type": "input_audio_buffer.speech_started"])
          ticks.continuation.yield()
          // An absence check: a tick within the limits must not end it.
          try await Task.sleep(for: .milliseconds(20))
          XCTAssertTrue(talk.live)
        }
        clock += 3 * 60
      } else {
        clock += 4 * 60 + 59
        ticks.continuation.yield()
        // An absence check: just under five minutes must not end it.
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(talk.live)
        clock += 1
      }
      ticks.continuation.yield()
      try await until { !talk.live }
      XCTAssertEqual(talk.notice, notice)
      XCTAssertEqual(talk.error, "")
      ticks.continuation.finish()
    }
  }

  func testRecordingOrReadAloudHoldingTheMicrophoneKeepsTalkFromStarting() {
    let server = FakeServer { _ in .init(body: Self.session) }
    let talk = talk(server, socket: FakeSocket(), audio: FakeAudio())
    MicrophoneOwnership.shared.owner = UUID()
    talk.start()
    XCTAssertEqual(talk.status, .idle)
    XCTAssertTrue(server.requests.isEmpty)
  }

  func testStartingTalkStopsAReplyBeingReadAloud() {
    let server = FakeServer { _ in .init(body: Self.session) }
    let talk = talk(server, socket: FakeSocket(), audio: FakeAudio())
    var stopped = false
    MicrophoneOwnership.shared.stopPlayback = { stopped = true }
    defer { MicrophoneOwnership.shared.stopPlayback = nil }
    talk.start()
    XCTAssertTrue(stopped)
  }
}

/// What a test's uplink sent, kept on the main actor where the uplink delivers.
@MainActor private final class SentEvents { var events: [String] = [] }

/// The Talk meter's audio level and the microphone uplink.
@MainActor final class TalkLevelTests: XCTestCase {
  private func pcm(_ samples: [Int16]) -> Data {
    samples.withUnsafeBufferPointer { Data(buffer: $0) }
  }

  /// A 440 Hz tone at `amplitude` of full scale, 24 kHz mono 16-bit.
  private func tone(amplitude: Double, frames: Int = 2_400) -> [Int16] {
    (0..<frames).map { Int16((amplitude * 32_767 * sin(2 * .pi * 440 * Double($0) / 24_000)).rounded()) }
  }

  func testSilenceReadsAsAnEmptyMeterAndSpeechFillsItWithinBounds() {
    XCTAssertEqual(TalkLevel.level(pcm: pcm(Array(repeating: 0, count: 2_400))), 0)
    XCTAssertEqual(TalkLevel.level(pcm: Data()), 0, "No audio is silence, not a crash")
    XCTAssertEqual(TalkLevel.level(pcm: Data([7])), 0, "A lone byte is no sample")
    // Faint hiss under the floor stays empty, so a quiet room does not twitch the bars.
    XCTAssertEqual(TalkLevel.level(pcm: pcm(tone(amplitude: 0.001))), 0)

    let speech = TalkLevel.level(pcm: pcm(tone(amplitude: 0.05)))
    XCTAssertGreaterThan(speech, 0)
    XCTAssertLessThan(speech, 1)
    XCTAssertGreaterThan(TalkLevel.level(pcm: pcm(tone(amplitude: 0.2))), speech, "Louder speech reads higher")
    XCTAssertEqual(TalkLevel.level(pcm: pcm(Array(repeating: .min, count: 480))), 1, "Full scale is capped at 1")
  }

  func testRootMeanSquareMatchesASineWave() {
    // A sine's RMS is its amplitude over the square root of two.
    XCTAssertEqual(TalkLevel.rms(pcm: pcm(tone(amplitude: 0.5, frames: 24_000))), 0.5 / 2.0.squareRoot(), accuracy: 0.001)
    let samples = tone(amplitude: 0.5, frames: 24_000)
    let viaPointer = samples.withUnsafeBufferPointer { TalkLevel.rms($0) }
    XCTAssertEqual(viaPointer, TalkLevel.rms(pcm: pcm(samples)), accuracy: 1e-9, "The audio thread's path agrees with the playback path")
  }

  func testSmoothingRisesFastFallsSlowlyAndStaysInRange() {
    let up = TalkLevel.smoothed(0, toward: 1)
    let down = TalkLevel.smoothed(1, toward: 0)
    XCTAssertEqual(up, TalkLevel.attack, accuracy: 1e-9)
    XCTAssertEqual(down, 1 - TalkLevel.release, accuracy: 1e-9)
    XCTAssertGreaterThan(up, 1 - down, "The meter jumps up with a word and eases down after it")
    for reading in [-3.0, 0.4, 7.0, .infinity] {
      let value = TalkLevel.smoothed(0.5, toward: reading)
      XCTAssertTrue((0...1).contains(value), "\(reading) gave \(value)")
    }
  }

  func testThePlaybackEnvelopeFollowsWhatPlaysNotWhatArrived() {
    var envelope = TalkPlaybackEnvelope()
    let loud = pcm(tone(amplitude: 0.3, frames: 2_400)), quiet = pcm(Array(repeating: 0, count: 2_400))
    envelope.schedule(pcm: loud, at: 1_000)
    // Queued behind the loud chunk, so it plays from frame 3,400.
    envelope.schedule(pcm: quiet, at: 1_100)
    XCTAssertEqual(envelope.level(at: 999), 0, "Nothing plays before the first chunk")
    XCTAssertGreaterThan(envelope.level(at: 2_000), 0)
    XCTAssertEqual(envelope.level(at: 4_000), 0, "The silent chunk reads silent when it plays")
    XCTAssertEqual(envelope.level(at: 10_000), 0, "The voice ran dry")
    // A chunk after a gap starts at the clock, not where the last one ended.
    envelope.schedule(pcm: loud, at: 20_000)
    XCTAssertGreaterThan(envelope.level(at: 20_100), 0)
    envelope.reset()
    XCTAssertEqual(envelope.level(at: 20_100), 0, "An interruption stops the meter with the voice")
  }

  func testTheMeterBarsStayWithinTheirFrameInEveryMode() {
    for mode in [TalkMeter.Mode.level, .breathing, .resting] {
      for energy in [-1.0, 0, 0.5, 1, 4] {
        for index in 0..<5 {
          for time in stride(from: 0.0, to: 2, by: 0.13) {
            let height = TalkMeter.height(index, mode: mode, energy: energy, time: time)
            XCTAssertTrue((TalkMeter.rest...1).contains(height), "\(mode) \(energy) \(index) \(time): \(height)")
          }
        }
      }
    }
    XCTAssertEqual(TalkMeter.height(2, mode: .level, energy: 0, time: 1), TalkMeter.rest, "Silence rests, it does not wave")
    XCTAssertGreaterThan(TalkMeter.height(2, mode: .level, energy: 1, time: 1), TalkMeter.height(2, mode: .level, energy: 0.2, time: 1))
  }

  func testMicrophoneChunksAreSentInOrderAsAppendEvents() async throws {
    let box = SentEvents()
    let uplink = TalkUplink { box.events.append($0) }
    let chunks = (0..<20).map { Data([UInt8($0), 0]) }
    for chunk in chunks { uplink.push(chunk) }
    try await until { box.events.count == chunks.count }
    XCTAssertEqual(box.events, chunks.map(TalkUplink.event))
    XCTAssertEqual(TalkUplink.event(Data([1, 0, 2, 0])), #"{"type":"input_audio_buffer.append","audio":"AQACAA=="}"#)
    uplink.close()
    uplink.push(Data([9, 9]))
    // Absence: a chunk after close must never be sent.
    try await Task.sleep(for: .milliseconds(100))
    XCTAssertEqual(box.events.count, chunks.count)
  }
}

/// Dictation: where a recording and its transcript go, and which engine writes it.
@MainActor final class VoiceControllerTests: XCTestCase {
  // MARK: A recording outlives a chat switch

  private func signIn(_ root: URL, token: String = "token-a") -> URL { root.appendingPathComponent(token + ".json") }

  private func clip(_ library: URL, _ chat: String) -> URL {
    library.deletingPathExtension().appendingPathExtension(chat + ".m4a")
  }

  func testRecordingFilesTellTheSameSignInApartFromAnother() {
    let root = URL(fileURLWithPath: "/tmp/offline/origin", isDirectory: true)
    let origin = VoiceOrigin(botId: "ranch", recordingURL: clip(signIn(root), "aaa"))
    XCTAssertTrue(origin.sameSignIn(clip(signIn(root), "bbb")))
    XCTAssertFalse(origin.sameSignIn(clip(signIn(root, token: "token-b"), "bbb")), "Another member's chat")
    XCTAssertFalse(origin.sameSignIn(nil), "No chat open, as after sign-out")
  }

  func testAnotherChatPointsBackToARecordingKeptForThisSignIn() {
    let root = URL(fileURLWithPath: "/tmp/offline/origin", isDirectory: true)
    let origin = VoiceOrigin(botId: "ranch", recordingURL: clip(signIn(root), "aaa"))
    let urls = ["ranch": origin.recordingURL]
    XCTAssertEqual(VoiceKeptElsewhere.reminder(origin, currentBotId: "kitchen", urlFor: { urls[$0] }), origin)
    XCTAssertNil(VoiceKeptElsewhere.reminder(origin, currentBotId: "ranch", urlFor: { urls[$0] }), "Its own chat shows the recording itself")
    XCTAssertNil(VoiceKeptElsewhere.reminder(origin, currentBotId: "kitchen", urlFor: { _ in nil }), "Signed out, or that chat left")
    XCTAssertNil(VoiceKeptElsewhere.reminder(nil, currentBotId: "kitchen", urlFor: { urls[$0] }))

    let kept = VoiceKeptElsewhere()
    kept.note(origin)
    kept.clear(clip(signIn(root), "bbb"))
    XCTAssertEqual(kept.origin, origin, "Another chat's file leaves the reminder")
    kept.clear(origin.recordingURL)
    XCTAssertNil(kept.origin)
  }

  private func temporaryRoot() -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("voice-switch-\(UUID().uuidString)", isDirectory: true)
    addTeardownBlock { @MainActor in
      try? FileManager.default.removeItem(at: root)
      VoiceController.fixtureRecording = false
      VoiceKeptElsewhere.shared.dismiss()
      MicrophoneOwnership.shared.owner = nil
    }
    return root
  }

  func testSwitchingChatsWhileRecordingKeepsTheAudioInTheChatItBeganIn() async throws {
    let root = temporaryRoot()
    VoiceController.fixtureRecording = true
    let library = signIn(root)
    let ranch = clip(library, "ranch"), kitchen = clip(library, "kitchen")
    let voice = VoiceController()
    voice.botId = "ranch"; voice.restoreRecording(from: ranch)
    await voice.startRecording()
    XCTAssertEqual(voice.state, .recording)

    // The composer moves to another chat as it does on a switch: it cancels, then points the controller there.
    voice.cancel()
    voice.botId = "kitchen"; voice.restoreRecording(from: kitchen)
    XCTAssertEqual(voice.state, .idle)
    XCTAssertNil(voice.recording, "The kitchen chat has no recording of its own")
    XCTAssertTrue(voice.notice.isEmpty, "The ranch chat's status stays with it")
    XCTAssertEqual(try Data(contentsOf: ranch), Data("fixture-recording".utf8), "What was said is kept for the ranch chat")
    XCTAssertEqual(VoiceKeptElsewhere.shared.origin, VoiceOrigin(botId: "ranch", recordingURL: ranch))

    // Going back picks it up, ready to transcribe there, and the reminder goes.
    voice.botId = "ranch"; voice.restoreRecording(from: ranch)
    XCTAssertEqual(voice.recording, Data("fixture-recording".utf8))
    XCTAssertEqual(voice.notice, "Recording kept. Transcribe it when you're ready, or discard it.")
    XCTAssertNil(VoiceKeptElsewhere.shared.origin)
  }

  func testAChatSwitchThatSkipsCancelStillKeepsTheAudioWithItsChat() async throws {
    let root = temporaryRoot()
    VoiceController.fixtureRecording = true
    let library = signIn(root)
    let ranch = clip(library, "ranch"), kitchen = clip(library, "kitchen")
    let voice = VoiceController()
    voice.botId = "ranch"; voice.restoreRecording(from: ranch)
    await voice.startRecording()
    voice.botId = "kitchen"; voice.restoreRecording(from: kitchen)
    XCTAssertEqual(voice.state, .idle, "A capture never carries on into another chat")
    XCTAssertTrue(FileManager.default.fileExists(atPath: ranch.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: kitchen.path), "Nothing lands in the chat opened meanwhile")
  }

  func testAnotherAccountOrCancelVoiceDropsTheCapture() async throws {
    let root = temporaryRoot()
    VoiceController.fixtureRecording = true
    let ranch = clip(signIn(root), "ranch")
    let voice = VoiceController()
    voice.botId = "ranch"; voice.restoreRecording(from: ranch)
    await voice.startRecording()
    voice.cancel()
    voice.restoreRecording(from: clip(signIn(root, token: "token-b"), "ranch"))
    XCTAssertFalse(FileManager.default.fileExists(atPath: ranch.path), "One member's audio never outlives their sign-in")
    XCTAssertNil(VoiceKeptElsewhere.shared.origin)

    let other = VoiceController()
    other.botId = "ranch"; other.restoreRecording(from: ranch)
    await other.startRecording()
    other.discardCapture()
    other.restoreRecording(from: clip(signIn(root), "kitchen"))
    XCTAssertFalse(FileManager.default.fileExists(atPath: ranch.path), "Cancel voice drops what was said")
    XCTAssertNil(VoiceKeptElsewhere.shared.origin)
  }

  func testATranscriptReachesTheChatThatAskedForItEvenAfterTheComposerMovesOn() async throws {
    let server = FakeServer { _ in .init(body: #"{"text":"Close the north gate","provider":"fixture"}"#) }
    let voice = VoiceController()
    voice.api = server.api(token: "fixture-token")
    voice.botId = "ranch"
    voice.localTranscriber = nil
    var ranch: [String] = [], kitchen: [String] = []
    voice.onTranscript = { ranch.append($0) }
    voice.transcribe(Data([1, 2, 3]))
    voice.onTranscript = { kitchen.append($0) }
    try await until { voice.state == .idle && !ranch.isEmpty }
    XCTAssertEqual(ranch, ["Close the north gate"])
    XCTAssertTrue(kitchen.isEmpty)
  }

  // MARK: Transcription

  func testOfflineDictationKeepsAudioForExplicitRetryAndNeverFallsBackToServer() async throws {
    let server = FakeServer { _ in .init(body: #"{"text":"Should never upload","provider":"fixture"}"#) }
    let voice = VoiceController()
    voice.api = server.api(token: "fixture-token")
    voice.serverAvailable = { false }
    voice.botId = "ranch"
    var transcripts: [String] = []
    voice.onTranscript = { transcripts.append($0) }
    voice.localTranscriber = nil
    let audio = Data([1, 2, 3])
    voice.transcribe(audio)
    try await until { voice.state == .idle }
    XCTAssertEqual(voice.recording, audio)
    XCTAssertTrue(transcripts.isEmpty)
    voice.localTranscriber = LocalTranscriber { _ in "Check the creek" }
    voice.transcribe(try XCTUnwrap(voice.recording))
    try await until { voice.state == .idle }
    XCTAssertNil(voice.recording)
    XCTAssertNil(server.lastRequest)
    XCTAssertEqual(transcripts, ["Check the creek"])
  }

  func testOnDeviceTranscriptionComesFirstAndTheServerCoversWhatItCannot() async throws {
    let server = FakeServer { _ in .init(body: #"{"text":"Check the pasture gate","provider":"fixture"}"#) }
    let voice = VoiceController()
    voice.api = server.api(token: "fixture-token")
    voice.botId = "ranch"
    var transcripts: [String] = []
    voice.onTranscript = { transcripts.append($0) }

    voice.localTranscriber = LocalTranscriber { _ in "Open the north gate" }
    voice.transcribe(Data([1, 2, 3]))
    try await until { voice.state == .idle && !transcripts.isEmpty }
    XCTAssertEqual(transcripts, ["Open the north gate"])
    XCTAssertNil(server.lastRequest, "On-device speech never uploads the recording")

    for local in [LocalTranscriber { _ in nil }, LocalTranscriber { _ in "" }] {
      transcripts = []
      voice.localTranscriber = local
      voice.transcribe(Data([1, 2, 3]))
      try await until { voice.state == .idle && !transcripts.isEmpty }
      XCTAssertEqual(transcripts, ["Check the pasture gate"])
    }
    XCTAssertEqual(server.lastRequest?.url?.path, "/api/bots/ranch/voice/transcribe")
  }
}
