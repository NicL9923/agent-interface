import Photos
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import AgentInterface

/// The image viewer and Save to Photos, table copies as HTML and pictures, quoting a passage of a reply, the model
/// picker's folded older models, and a recording that outlives a chat switch.
@MainActor final class CarryoverUXTests: XCTestCase {
  // MARK: Model picker folds older models

  private func model(_ id: String) -> ModelInfo { ModelInfo(id: id, name: id, available: true) }
  private func provider(_ id: String, harness: String? = nil, _ models: [String]) -> ModelProviderInfo {
    ModelProviderInfo(id: id, name: id, aliases: nil, harness: harness, authenticated: true, connection: nil, warning: nil,
      models: models.map(model))
  }

  func testModelIdsReadAsAFamilyAndAVersion() {
    let cases: [(String, String, [Int])] = [
      ("claude-opus-4-5", "claude-opus-#", [4, 5]),
      ("claude-opus-4-5-20251101", "claude-opus-#", [4, 5]),
      ("claude-3-5-sonnet-20241022", "claude-#-sonnet", [3, 5]),
      ("gpt-5.2-codex", "gpt-#-codex", [5, 2]),
      ("GPT-4o", "gpt-#o", [4]),
      ("llama-3.1-70b", "llama-#-70b", [3, 1]),
      ("gemini-2.5-pro-preview-06-05", "gemini-#-pro", [2, 5]),
      ("gemini-3-pro-latest", "gemini-#-pro", [3]),
      ("o4-mini", "o#-mini", [4]),
      ("openrouter/anthropic/claude-sonnet-4", "openrouter/anthropic/claude-sonnet-#", [4]),
    ]
    for (id, family, version) in cases {
      XCTAssertEqual(ModelLineage.parse(id), ModelLineage.Parsed(family: family, version: version), id)
    }
    XCTAssertNil(ModelLineage.parse("default"), "A name with no number has no lineage, so it never folds")
    XCTAssertTrue(ModelLineage.isEarlier([4], than: [4, 5]))
    XCTAssertFalse(ModelLineage.isEarlier([4, 0], than: [4]), "4 and 4.0 are the same version")
    XCTAssertFalse(ModelLineage.isEarlier([10], than: [9, 9]), "Versions compare as numbers, not text")
  }

  func testOnlyAModelWithANewerVersionOfItsOwnFamilyIsOlder() {
    let models = ["claude-opus-5-5", "claude-opus-4-5", "claude-opus-4-1", "claude-sonnet-4-5", "claude-haiku-4-5",
      "claude-3-7-sonnet", "claude-3-5-sonnet-20241022", "default", "gpt-5", "gpt-5-2025-08-07"].map(model)
    XCTAssertEqual(ModelLineage.older(in: models), ["claude-opus-4-5", "claude-opus-4-1", "claude-3-5-sonnet-20241022"])
    XCTAssertTrue(ModelLineage.older(in: []).isEmpty)
  }

  func testOlderModelsFoldBehindShowMoreButFavoritesTheSelectionAndSearchStayVisible() {
    let models = ["gpt-5.2", "gpt-5.1", "gpt-5", "gpt-4.1", "o3"].map(model)
    let older = ModelLineage.older(in: models)
    XCTAssertEqual(older, ["gpt-5.1", "gpt-5", "gpt-4.1"])

    let folded = ModelFold(models: models, older: older, pinned: [], searching: false, expanded: false)
    XCTAssertEqual(folded.shownIds, ["gpt-5.2", "o3"])
    XCTAssertEqual(folded.toggleable, 3)
    XCTAssertEqual(folded.toggleTitle, "Show more (3)")

    let open = ModelFold(models: models, older: older, pinned: [], searching: false, expanded: true)
    XCTAssertEqual(open.shownIds, ["gpt-5.2", "o3", "gpt-5.1", "gpt-5", "gpt-4.1"], "Older models follow, right above the toggle")
    XCTAssertEqual(open.toggleTitle, "Show less")

    let pinned = ModelFold(models: models, older: older, pinned: ["gpt-4.1"], searching: false, expanded: false)
    XCTAssertEqual(pinned.shownIds, ["gpt-5.2", "o3", "gpt-4.1"], "A favorite or the selected model never folds")
    XCTAssertEqual(pinned.toggleable, 2)

    let searching = ModelFold(models: Array(models.prefix(3)), older: older, pinned: [], searching: true, expanded: false)
    XCTAssertEqual(searching.shownIds, ["gpt-5.2", "gpt-5.1", "gpt-5"], "A search lists every match flat")
    XCTAssertEqual(searching.toggleable, 0, "No toggle while searching")

    let everyOlderPinned = ModelFold(models: models, older: older, pinned: older, searching: false, expanded: true)
    XCTAssertEqual(everyOlderPinned.toggleable, 0)
    XCTAssertFalse(everyOlderPinned.expanded, "Nothing to show or hide means no toggle and no expanded state")
  }

  func testTheCatalogFilterPinsFavoritesAndTheSelectionPerProvider() {
    let openai = provider("openai", harness: "codex", ["gpt-5.2", "gpt-5.1", "gpt-4.1"])
    let anthropic = provider("anthropic", harness: "claude-code", ["claude-opus-5-5", "claude-opus-4-5"])
    let favorites = [ModelChoice(provider: "openai", model: "gpt-4.1", harness: "codex")]
    let selection = ModelChoice(provider: "anthropic", model: "claude-opus-4-5", harness: "claude-code")

    let shown = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: "all", favorites: favorites,
      currentHarness: nil, selection: selection)
    XCTAssertEqual(shown.fold(openai, expanded: false).shownIds, ["gpt-5.2", "gpt-4.1"])
    XCTAssertEqual(shown.fold(openai, expanded: false).toggleable, 1)
    XCTAssertEqual(shown.fold(anthropic, expanded: false).shownIds, ["claude-opus-5-5", "claude-opus-4-5"])
    XCTAssertEqual(shown.fold(anthropic, expanded: false).toggleable, 0, "The only older model is selected, so nothing folds")

    let searched = ModelCatalogFilter(providers: [openai, anthropic], query: "gpt 5", filter: "all", favorites: [],
      currentHarness: nil, selection: selection)
    XCTAssertEqual(searched.fold(openai, expanded: false).shownIds, ["gpt-5.2", "gpt-5.1"])

    let otherHarness = ModelChoice(provider: "openai", model: "gpt-5.1", harness: "other")
    let unmatched = ModelCatalogFilter(providers: [openai], query: "", filter: "all", favorites: [], currentHarness: nil,
      selection: otherHarness)
    XCTAssertEqual(unmatched.fold(openai, expanded: false).shownIds, ["gpt-5.2"], "Another harness's selection pins nothing here")

    XCTAssertTrue(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: "claude-opus-4-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: "claude-opus-5-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(models: anthropic.models, selectedModel: ""))

    let precomputed = Dictionary(uniqueKeysWithValues: [openai, anthropic].map { ($0.sectionKey, ModelLineage.older(in: $0.models)) })
    let shownCached = ModelCatalogFilter(providers: [openai, anthropic], query: "", filter: "all", favorites: favorites,
      currentHarness: nil, selection: selection, olderByProvider: precomputed)
    for p in [openai, anthropic] {
      for exp in [false, true] {
        XCTAssertEqual(shownCached.fold(p, expanded: exp).shownIds, shown.fold(p, expanded: exp).shownIds)
        XCTAssertEqual(shownCached.fold(p, expanded: exp).toggleable, shown.fold(p, expanded: exp).toggleable)
      }
    }
    let searchedCached = ModelCatalogFilter(providers: [openai, anthropic], query: "gpt 5", filter: "all", favorites: [],
      currentHarness: nil, selection: selection, olderByProvider: precomputed)
    XCTAssertEqual(searchedCached.fold(openai, expanded: false).shownIds, searched.fold(openai, expanded: false).shownIds)
    XCTAssertEqual(searchedCached.fold(openai, expanded: false).toggleable, 0)
    XCTAssertTrue(ModelPickerRules.olderStartsExpanded(older: precomputed[anthropic.sectionKey] ?? [], selectedModel: "claude-opus-4-5"))
    XCTAssertFalse(ModelPickerRules.olderStartsExpanded(older: precomputed[anthropic.sectionKey] ?? [], selectedModel: "claude-opus-5-5"))
  }

  // MARK: Tables copied as HTML and as a picture

  private let table = MarkdownTable(header: ["Name", "**Amount**", "Note"], alignments: [.leading, .trailing, .center],
    rows: [["Ada & co", "1,200", "[docs](https://example.com/a?b=1&c=2)"], ["x > y", "`x`", "*soon* ~~never~~"]])

  func testATableCopiesAsEscapedHTMLWithItsAlignmentAndInlineStyles() {
    let html = TableExport.html(table)
    XCTAssertEqual(html, """
      <table><thead><tr><th>Name</th><th style="text-align: right"><strong>Amount</strong></th>\
      <th style="text-align: center">Note</th></tr></thead><tbody>\
      <tr><td>Ada &amp; co</td><td style="text-align: right">1,200</td>\
      <td style="text-align: center"><a href="https://example.com/a?b=1&amp;c=2">docs</a></td></tr>\
      <tr><td>x &gt; y</td><td style="text-align: right"><code>x</code></td>\
      <td style="text-align: center"><em>soon</em> <del>never</del></td></tr></tbody></table>
      """)
    XCTAssertTrue(TableExport.html(table, rightToLeft: true).hasPrefix(#"<table dir="rtl">"#))
    let headerOnly = MarkdownTable(header: ["A"], alignments: [.leading], rows: [])
    XCTAssertEqual(TableExport.html(headerOnly), "<table><thead><tr><th>A</th></tr></thead></table>")
    XCTAssertEqual(TableExport.inlineHTML("[x](javascript:alert(1))"), "x", "Only web and mail links stay links")
    XCTAssertEqual(TableExport.escape(#"a"b'c"#), "a&quot;b&#39;c")
  }

  func testTheHTMLCopyCarriesRichAndPlainFlavors() throws {
    let markup = TableExport.html(table)
    let item = TableExport.htmlItem(markup)
    XCTAssertEqual(item[UTType.html.identifier] as? String, #"<meta charset="utf-8">"# + markup)
    XCTAssertEqual(item[UTType.utf8PlainText.identifier] as? String, markup, "A plain-text paste gets the markup itself")
  }

  func testATablePictureKeepsTheScreenDensityUnlessThatMakesItTooLarge() throws {
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 300, height: 120), displayScale: 3), 3)
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 4_096, height: 200), displayScale: 3), 2)
    XCTAssertEqual(TableExport.pngScale(size: .zero, displayScale: 2), 2)
    XCTAssertEqual(TableExport.pngScale(size: CGSize(width: 10, height: 10), displayScale: 0), 1)

    let png = try XCTUnwrap(TableExport.png(table, scheme: .dark, displayScale: 2))
    XCTAssertEqual(Array(png.prefix(4)), [0x89, 0x50, 0x4E, 0x47], "The copy is PNG data")
    let image = try XCTUnwrap(UIImage(data: png)?.cgImage)
    XCTAssertGreaterThan(image.width, 32 * 2, "The picture holds the table and its 16-point margins")
    XCTAssertGreaterThan(image.height, 32 * 2)
  }

  // MARK: Quoting a passage of a reply

  func testAPassageIsTheSelectedWordsTrimmedAndSafeForAStaleRange() {
    let text = "First line.\n\nSecond line holds the answer."
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 13, length: 11)), "Second line")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 13, length: 500)), "Second line holds the answer.")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: 500, length: 3)), "")
    XCTAssertEqual(PassageQuote.selection(in: text, range: NSRange(location: NSNotFound, length: 0)), "")
    XCTAssertEqual(PassageQuote.selection(in: "🐎 gate", range: NSRange(location: 0, length: 2)), "🐎", "Ranges count UTF-16 units")
    XCTAssertEqual(PassageQuote.passage("\n  the gate is latched \n"), "the gate is latched")
    XCTAssertNil(PassageQuote.passage(" \n\t"))
    XCTAssertEqual(PassageQuote.summary("one"), "1 word selected")
    XCTAssertEqual(PassageQuote.summary("the north\ngate"), "3 words selected")
    XCTAssertEqual(ReplyQuote.block("Second line\nholds it"), "> Second line\n> holds it\n\n")
  }

  func testOnlyASettledReplyCanBeQuotedAPassageAtATime() {
    XCTAssertTrue(PassageQuote.quotable(Message(id: "a1", role: "assistant", text: "It is latched.")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "u1", role: "user", text: "Is it latched?")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "a2-inflight", role: "assistant", text: "Still writing")))
    XCTAssertFalse(PassageQuote.quotable(Message(id: "a3", role: "assistant", text: "")))
    var progress = Message(id: "a4", role: "assistant", text: "I'll check the gate first.")
    progress.interim = true
    XCTAssertFalse(PassageQuote.quotable(progress), "A progress line is never the answer")
    XCTAssertEqual(ReplyQuote.quote("Anything", store: nil), .refused, "With no open chat nothing is quoted")
  }

  // MARK: Image viewer and Save to Photos

  func testTheViewerOpensPicturesItCanDrawAndLeavesTheRestToQuickLook() {
    for mime in ["image/png", "image/jpeg", "IMAGE/HEIC", "image/webp; charset=binary", "image/gif"] {
      XCTAssertTrue(ImageViewerRules.opensInViewer(mime: mime), mime)
    }
    for mime in ["image/svg+xml", "application/pdf", "text/plain", "", "imagery/png"] {
      XCTAssertFalse(ImageViewerRules.opensInViewer(mime: mime), mime)
    }
  }

  func testASwipeClosesTheViewerWhenItGoesFarEnoughOrIsFlicked() {
    let height: CGFloat = 900
    XCTAssertEqual(ImageViewerRules.dismissProgress(translation: 150, height: height), 0.5)
    XCTAssertEqual(ImageViewerRules.dismissProgress(translation: -600, height: height), 1, "Up closes too, and progress stops at 1")
    XCTAssertEqual(ImageViewerRules.dismissProgress(translation: 50, height: 0), 0)
    XCTAssertTrue(ImageViewerRules.shouldDismiss(translation: 160, velocity: 0, height: height))
    XCTAssertFalse(ImageViewerRules.shouldDismiss(translation: 100, velocity: 200, height: height))
    XCTAssertTrue(ImageViewerRules.shouldDismiss(translation: 40, velocity: 1_400, height: height), "A quick flick closes it")
    XCTAssertFalse(ImageViewerRules.shouldDismiss(translation: 40, velocity: -1_400, height: height),
      "A flick back toward the middle cancels")
    XCTAssertFalse(ImageViewerRules.shouldDismiss(translation: 10, velocity: 2_000, height: height), "A tap's jitter is not a swipe")
    XCTAssertEqual(ImageViewerRules.backdropOpacity(progress: 0), 1)
    XCTAssertEqual(ImageViewerRules.backdropOpacity(progress: 1), 0.15, accuracy: 0.0001)
    XCTAssertEqual(ImageViewerRules.dragScale(progress: 1), 0.8, accuracy: 0.0001)
  }

  func testTheViewerFitsThePictureAndZoomsAsFarAsItsPixelsGo() {
    XCTAssertEqual(ImageViewerRules.fitted(CGSize(width: 4_000, height: 3_000), in: CGSize(width: 400, height: 800)),
      CGSize(width: 400, height: 300))
    XCTAssertEqual(ImageViewerRules.fitted(.zero, in: CGSize(width: 400, height: 800)), .zero)
    let fitted = CGSize(width: 400, height: 300)
    XCTAssertEqual(ImageViewerRules.maximumZoom(imagePixels: CGSize(width: 600, height: 450), fitted: fitted, screenScale: 3), 3,
      "A small picture still zooms three times")
    XCTAssertEqual(ImageViewerRules.maximumZoom(imagePixels: CGSize(width: 6_000, height: 4_500), fitted: fitted, screenScale: 3), 5)
    XCTAssertEqual(ImageViewerRules.maximumZoom(imagePixels: CGSize(width: 48_000, height: 36_000), fitted: fitted, screenScale: 3), 8)
    XCTAssertTrue(ImageViewerRules.sameShape(CGSize(width: 1_600, height: 1_200), CGSize(width: 3_072, height: 2_304)),
      "A sharper decode of the same picture swaps in without resetting the zoom")
    XCTAssertFalse(ImageViewerRules.sameShape(CGSize(width: 1_600, height: 1_200), CGSize(width: 1_200, height: 1_600)))
    XCTAssertFalse(ImageViewerRules.sameShape(.zero, CGSize(width: 1, height: 1)))
    XCTAssertEqual(ImageViewerRules.doubleTapZoom(maximum: 8), 2.5)
    XCTAssertEqual(ImageViewerRules.doubleTapZoom(maximum: 2), 2)
  }

  private func picture(width: CGFloat, height: CGFloat) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { context in
      UIColor.systemTeal.setFill(); context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    }
  }

  func testTheZoomingViewCentersThePictureAndKeepsTheZoomWhenASharperCopyArrives() {
    let view = ZoomingImageScrollView(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
    view.display(picture(width: 800, height: 600))
    view.layoutIfNeeded()
    XCTAssertEqual(view.imageView.frame.size, CGSize(width: 400, height: 300))
    XCTAssertEqual(view.contentInset.top, 250, "A wide picture sits in the middle of a tall screen")
    XCTAssertEqual(view.minimumZoomScale, 1)
    XCTAssertGreaterThanOrEqual(view.maximumZoomScale, 3)

    view.setZoomScale(2, animated: false)
    view.display(picture(width: 1_600, height: 1_200))
    view.layoutIfNeeded()
    XCTAssertEqual(view.zoomScale, 2, accuracy: 0.001, "The sharper copy keeps the reader's zoom")

    view.display(picture(width: 300, height: 900))
    view.layoutIfNeeded()
    XCTAssertEqual(view.zoomScale, 1, accuracy: 0.001, "Another shape fits the screen afresh")
    XCTAssertEqual(view.imageView.frame.size.height, 800, accuracy: 0.001)
  }

  func testSavingToPhotosAsksOnceAndSaysWhereToAllowItWhenDenied() throws {
    XCTAssertEqual(PhotoSave.access(.authorized), .granted)
    XCTAssertEqual(PhotoSave.access(.limited), .granted)
    XCTAssertEqual(PhotoSave.access(.notDetermined), .ask)
    XCTAssertEqual(PhotoSave.access(.denied), .denied)
    XCTAssertEqual(PhotoSave.access(.restricted), .denied)
    XCTAssertTrue(PhotoSave.message(.denied).contains("Settings"))
    XCTAssertEqual(PhotoSave.message(.saved), "Saved to Photos.")

    let png = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { context in
      UIColor.systemGreen.setFill(); context.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
    }
    XCTAssertTrue(PhotoSave.isPicture(png))
    XCTAssertFalse(PhotoSave.isPicture(Data("Not a picture at all".utf8)))
    XCTAssertFalse(PhotoSave.isPicture(Data()))
  }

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
}
