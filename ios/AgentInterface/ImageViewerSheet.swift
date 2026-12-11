import ImageIO
import Photos
import SwiftUI
import UIKit

/// A picture opened from the transcript in the full-screen viewer.
struct ImageViewerItem: Identifiable, Equatable {
  /// The app server's `/api/files/<id>` path the picture downloads from.
  var path: String
  /// The file's name, which a shared or saved copy keeps.
  var name: String
  /// What VoiceOver reads for the picture: its alt text or file name.
  var label: String
  var id: String { path }
}

/// The viewer's rules, apart from its views so they can be tested.
enum ImageViewerRules {
  /// Pictures the viewer can draw. Anything else, such as an SVG, which iOS does not decode, opens in Quick Look.
  static func opensInViewer(mime: String) -> Bool {
    let type = mime.lowercased().split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
    return type.hasPrefix("image/") && type != "image/svg+xml"
  }
  /// The longest side, in pixels, the viewer decodes a picture at: sharp at full zoom on any iPhone or iPad,
  /// without holding a camera photo's full 48 megapixels in memory.
  static let maxPixelSize = 3_072
  /// How far a downward or upward swipe has gone toward closing the viewer, from 0 to 1: a third of the screen's
  /// height closes it fully.
  static func dismissProgress(translation: CGFloat, height: CGFloat) -> CGFloat {
    guard height > 0 else { return 0 }
    return min(abs(translation) / (height / 3), 1)
  }
  /// A swipe closes the viewer when it has gone far enough, or was flicked fast enough in the direction it moved.
  static func shouldDismiss(translation: CGFloat, velocity: CGFloat, height: CGFloat) -> Bool {
    if dismissProgress(translation: translation, height: height) >= 0.5 { return true }
    let flicked = abs(velocity) > 900
    return flicked && abs(translation) > 24 && (translation.sign == velocity.sign)
  }
  /// The backdrop fades as the picture is swiped away, so the conversation shows through behind it.
  static func backdropOpacity(progress: CGFloat) -> Double { Double(max(0, 1 - progress * 0.85)) }
  /// The picture shrinks slightly as it is swiped away, as in Messages and Photos.
  static func dragScale(progress: CGFloat) -> CGFloat { 1 - min(max(progress, 0), 1) * 0.2 }
  /// The deepest zoom: at least 3 times, and as far as the picture's own pixels go, up to 8 times.
  static func maximumZoom(imagePixels: CGSize, fitted: CGSize, screenScale: CGFloat) -> CGFloat {
    guard fitted.width > 0, fitted.height > 0, screenScale > 0 else { return 3 }
    let native = max(imagePixels.width / (fitted.width * screenScale), imagePixels.height / (fitted.height * screenScale))
    return min(max(3, native), 8)
  }
  /// Double-tap zooms in to two and a half times, or the deepest zoom when that is less.
  static func doubleTapZoom(maximum: CGFloat) -> CGFloat { min(2.5, maximum) }
  /// Whether two pictures have the same shape, as two decodes of one file do.
  static func sameShape(_ lhs: CGSize, _ rhs: CGSize) -> Bool {
    guard lhs.width > 0, lhs.height > 0, rhs.width > 0, rhs.height > 0 else { return false }
    return abs(lhs.width / lhs.height - rhs.width / rhs.height) < 0.01
  }
  /// The picture's size when it fits the screen, keeping its shape.
  static func fitted(_ image: CGSize, in bounds: CGSize) -> CGSize {
    guard image.width > 0, image.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
    let scale = min(bounds.width / image.width, bounds.height / image.height)
    return CGSize(width: image.width * scale, height: image.height * scale)
  }
}

/// Saving a picture to the photo library with add-only access, which asks once and never reads the library.
enum PhotoSave {
  enum Access: Equatable { case granted, ask, denied }
  enum Outcome: Equatable { case saved, denied, unsupported, failed }
  static func access(_ status: PHAuthorizationStatus) -> Access {
    switch status {
    case .authorized, .limited: .granted
    case .notDetermined: .ask
    case .denied, .restricted: .denied
    @unknown default: .denied
    }
  }
  /// Whether iOS can read the bytes as a picture at all; an SVG or a file that is not an image cannot be saved.
  static func isPicture(_ data: Data) -> Bool {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return false }
    return CGImageSourceGetCount(source) > 0 && CGImageSourceGetType(source) != nil
  }
  /// What the person reads after a save. A denied save says where to allow it.
  static func message(_ outcome: Outcome) -> String {
    switch outcome {
    case .saved: "Saved to Photos."
    case .denied: "WildBots can't add to Photos. Allow it in Settings, under Privacy & Security > Photos."
    case .unsupported: "This picture's format can't be saved to Photos."
    case .failed: "The picture couldn't be saved to Photos. Try again."
    }
  }
  /// Adds the original file to Photos, so it keeps its format and details. A format Photos refuses as is is
  /// saved as the decoded picture instead.
  static func save(_ data: Data) async -> Outcome {
    guard isPicture(data) else { return .unsupported }
    var status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
    if access(status) == .ask { status = await PHPhotoLibrary.requestAuthorization(for: .addOnly) }
    guard access(status) == .granted else { return .denied }
    do {
      try await PHPhotoLibrary.shared().performChanges {
        PHAssetCreationRequest.forAsset().addResource(with: .photo, data: data, options: nil)
      }
      return .saved
    } catch {
      guard let image = UIImage(data: data) else { return .failed }
      do {
        try await PHPhotoLibrary.shared().performChanges {
          PHAssetChangeRequest.creationRequestForAsset(from: image)
        }
        return .saved
      } catch {
        return .failed
      }
    }
  }
}

extension ImageViewerItem {
  /// Downloads the original file for the account it was opened under. A sign-out or another account meanwhile
  /// ends it, so one account's picture never lands in another's session.
  @MainActor func originalData(_ store: AppStore) async throws -> Data {
    guard let api = store.api, path.hasPrefix("/api/files/") else { throw CancellationError() }
    let scope = store.scope
    let data = try await api.data(path: path)
    guard !Task.isCancelled, store.scope == scope, store.api === api else { throw CancellationError() }
    return data
  }
}

/// A transcript picture's long-press actions: open it, save the original to Photos, or copy it.
struct ImageContextActions: View {
  var item: ImageViewerItem
  var open: () -> Void
  @Environment(AppStore.self) private var store: AppStore?
  var body: some View {
    Button("Open", systemImage: "arrow.up.left.and.arrow.down.right", action: open)
    Button("Save to Photos", systemImage: "square.and.arrow.down") { item.saveToPhotos(store) }
    Button("Copy Image", systemImage: "doc.on.doc") { item.copyImage(store) }
  }
}

extension ImageViewerItem {
  /// Saves the original file to Photos from the transcript, saying how it went in the conversation's notice line.
  @MainActor func saveToPhotos(_ store: AppStore?) {
    guard let store else { return }
    Task {
      do {
        let data = try await originalData(store)
        let outcome = await PhotoSave.save(data)
        let message = PhotoSave.message(outcome)
        store.notice = message
        AccessibilityNotification.Announcement(message).post()
      } catch is CancellationError {
      } catch {
        store.report(error)
      }
    }
  }
  /// Copies the picture as it was sent, so a paste keeps its format.
  @MainActor func copyImage(_ store: AppStore?) {
    guard let store else { return }
    Task {
      do {
        let data = try await originalData(store)
        guard let image = UIImage(data: data) else {
          store.notice = "This picture's format can't be copied."
          return
        }
        UIPasteboard.general.image = image
        AccessibilityNotification.Announcement("Picture copied.").post()
      } catch is CancellationError {
      } catch {
        store.report(error)
      }
    }
  }
}

extension View {
  /// Opens transcript pictures in the full-screen viewer. It appears without the sheet's slide, then fades and
  /// grows in itself, so the conversation stays in view behind it while it opens and closes.
  func imageViewer(_ item: Binding<ImageViewerItem?>, store: AppStore?) -> some View {
    fullScreenCover(item: item) { value in
      Group {
        if let store {
          ImageViewerSheet(item: value, store: store).coveringChat(store)
        } else {
          ImageViewerSheet(item: value, store: nil)
        }
      }.presentationBackground(.clear)
    }
  }
}

/// Opens a picture in the viewer without the full-screen cover's slide.
@MainActor func presentImageViewer(_ item: ImageViewerItem, in binding: Binding<ImageViewerItem?>) {
  var transaction = Transaction()
  transaction.disablesAnimations = true
  withTransaction(transaction) { binding.wrappedValue = item }
}

/// The picture full screen, modelled on Messages: pinch or double-tap to zoom, pan while zoomed, swipe up or
/// down to close with the backdrop fading behind it, and a tap to show or hide the controls, which share the
/// original file or save it to Photos.
struct ImageViewerSheet: View {
  var item: ImageViewerItem
  var store: AppStore?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var image: UIImage?
  @State private var original: Data?
  /// The original written to a protected temporary file for the share sheet, which shares it by name.
  @State private var shareFile: URL?
  @State private var failed = false
  @State private var chromeHidden = false
  @State private var dragProgress: CGFloat = 0
  @State private var shown = false
  @State private var saving = false
  @State private var saveOutcome: PhotoSave.Outcome?

  var body: some View {
    let visible = shown ? 1.0 : 0.0
    ZStack {
      Color.black.opacity(ImageViewerRules.backdropOpacity(progress: dragProgress) * visible).ignoresSafeArea()
        .accessibilityHidden(true)
      content
        .opacity(visible)
        .scaleEffect(shown || reduceMotion ? 1 : 0.94)
      if !chromeHidden { chrome.opacity(Double(max(0, 1 - dragProgress * 3)) * visible) }
    }
    .statusBarHidden(chromeHidden)
    .persistentSystemOverlays(chromeHidden ? .hidden : .automatic)
    .onAppear {
      if reduceMotion { shown = true } else { withAnimation(.easeOut(duration: 0.22)) { shown = true } }
    }
    .task(id: item.path) { await load() }
    .onDisappear {
      if let shareFile { try? FileManager.default.removeItem(at: shareFile.deletingLastPathComponent()) }
    }
    .accessibilityAction(.escape) { close() }
    .alert(saveOutcome.map(PhotoSave.message) ?? "", isPresented: Binding(
      get: { saveOutcome != nil && saveOutcome != .saved }, set: { if !$0 { saveOutcome = nil } }
    )) {
      if saveOutcome == .denied {
        Button("Open Settings") {
          if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        }
      }
      Button("OK", role: .cancel) {}
    }
    .sensoryFeedback(.success, trigger: saveOutcome) { _, now in now == .saved }
  }

  @ViewBuilder private var content: some View {
    if let image {
      ZoomableImage(image: image,
        onSingleTap: { withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) { chromeHidden.toggle() } },
        onDragProgress: { dragProgress = $0 },
        onDismiss: dismissWithoutAnimation)
        .ignoresSafeArea()
        .accessibilityElement()
        .accessibilityLabel(item.label)
        .accessibilityAddTraits(.isImage)
        .accessibilityAction(named: "Save to Photos") { save() }
        .accessibilityIdentifier("imageViewer.image")
    } else if failed {
      VStack(spacing: 12) {
        Image(systemName: "photo.badge.exclamationmark").font(.largeTitle).accessibilityHidden(true)
        Text("This picture couldn't be loaded.").font(.headline)
        Button("Try Again") { Task { await load() } }.buttonStyle(.bordered).tint(.white)
      }.foregroundStyle(.white)
    } else {
      ProgressView().tint(.white).controlSize(.large).accessibilityLabel("Loading picture")
    }
  }

  private var chrome: some View {
    VStack {
      HStack(spacing: 12) {
        roundButton("Close", systemImage: "xmark", action: close).accessibilityIdentifier("imageViewer.close")
        Text(item.name).font(.subheadline.weight(.semibold)).foregroundStyle(.white).lineLimit(1)
          .frame(maxWidth: .infinity).accessibilityHidden(true)
        Color.clear.frame(width: 44, height: 44)
      }
      Spacer()
      HStack {
        if let shareFile {
          ShareLink(item: shareFile) {
            Image(systemName: "square.and.arrow.up").font(.title3).frame(width: 44, height: 44).contentShape(Circle())
          }
          .foregroundStyle(.white).glassSurface(Circle(), interactive: true)
          .accessibilityLabel("Share picture").accessibilityIdentifier("imageViewer.share")
        }
        Spacer()
        if saving {
          ProgressView().tint(.white).frame(width: 44, height: 44).glassSurface(Circle())
            .accessibilityLabel("Saving to Photos")
        } else {
          roundButton("Save to Photos", systemImage: "square.and.arrow.down", action: save)
            .disabled(original == nil).accessibilityIdentifier("imageViewer.save")
        }
      }
    }
    .padding(.horizontal, 16).padding(.vertical, 8)
    .transition(.opacity)
  }

  private func roundButton(_ title: String, systemImage: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: systemImage).font(.title3).frame(width: 44, height: 44).contentShape(Circle())
    }
    .buttonStyle(.plain).foregroundStyle(.white).glassSurface(Circle(), interactive: true)
    .accessibilityLabel(title)
  }

  private func load() async {
    guard let store else { failed = true; return }
    failed = false
    // The transcript's decode, when it is still in memory, shows at once while the sharper one loads.
    if image == nil { image = AuthenticatedImage.cachedImage(item.path, store) }
    do {
      let data = try await item.originalData(store)
      let decoded = await Task.detached(priority: .userInitiated) {
        AuthenticatedImage.downsampled(data, maxPixelSize: ImageViewerRules.maxPixelSize)
      }.value
      guard !Task.isCancelled else { return }
      original = data
      if let decoded { image = decoded } else if image == nil { failed = true }
      if shareFile == nil { shareFile = try? await AppStore.writePreview(data, named: item.name) }
    } catch is CancellationError {
    } catch {
      if image == nil { failed = true }
    }
  }

  private func save() {
    guard let original, !saving else { return }
    saveOutcome = nil
    saving = true
    Task {
      let outcome = await PhotoSave.save(original)
      saving = false
      saveOutcome = outcome
      AccessibilityNotification.Announcement(PhotoSave.message(outcome)).post()
    }
  }

  private func close() {
    guard !reduceMotion else { dismissWithoutAnimation(); return }
    withAnimation(.easeIn(duration: 0.18)) { shown = false } completion: { dismissWithoutAnimation() }
  }

  private func dismissWithoutAnimation() {
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { dismiss() }
  }
}

/// A picture in a zooming scroll view, the way Photos and Messages show one: UIKit's own pinch, pan and bounce,
/// with a vertical swipe that carries the picture away while it is not zoomed in.
struct ZoomableImage: UIViewRepresentable {
  var image: UIImage
  var onSingleTap: () -> Void
  var onDragProgress: (CGFloat) -> Void
  var onDismiss: () -> Void

  func makeUIView(context: Context) -> ZoomingImageScrollView {
    let view = ZoomingImageScrollView()
    update(view)
    return view
  }
  func updateUIView(_ view: ZoomingImageScrollView, context: Context) { update(view) }
  private func update(_ view: ZoomingImageScrollView) {
    view.onSingleTap = onSingleTap
    view.onDragProgress = onDragProgress
    view.onDismiss = onDismiss
    if view.imageView.image !== image { view.display(image) }
  }
}

final class ZoomingImageScrollView: UIScrollView, UIScrollViewDelegate {
  let imageView = UIImageView()
  var onSingleTap: () -> Void = {}
  var onDragProgress: (CGFloat) -> Void = { _ in }
  var onDismiss: () -> Void = {}
  private var laidOutSize: CGSize = .zero
  private lazy var dismissPan = UIPanGestureRecognizer(target: self, action: #selector(handleDismissPan(_:)))

  override init(frame: CGRect) {
    super.init(frame: frame)
    delegate = self
    backgroundColor = .clear
    showsVerticalScrollIndicator = false
    showsHorizontalScrollIndicator = false
    contentInsetAdjustmentBehavior = .never
    decelerationRate = .fast
    bouncesZoom = true
    imageView.isAccessibilityElement = false
    addSubview(imageView)

    let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
    doubleTap.numberOfTapsRequired = 2
    addGestureRecognizer(doubleTap)
    let singleTap = UITapGestureRecognizer(target: self, action: #selector(handleSingleTap))
    singleTap.require(toFail: doubleTap)
    addGestureRecognizer(singleTap)
    addGestureRecognizer(dismissPan)
    // Panning a zoomed picture waits only until the swipe to close has declined, which it does at once when zoomed.
    panGestureRecognizer.require(toFail: dismissPan)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  /// Shows a picture. A sharper copy of the one already shown, as when the original arrives after the transcript's
  /// decode, swaps in place, keeping the reader's zoom and position.
  func display(_ image: UIImage) {
    let previous = imageView.image
    imageView.image = image
    if let previous, ImageViewerRules.sameShape(previous.size, image.size), laidOutSize == bounds.size {
      updateMaximumZoom()
      return
    }
    laidOutSize = .zero
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if bounds.size != laidOutSize, bounds.width > 0, bounds.height > 0 {
      laidOutSize = bounds.size
      fit()
    }
    center()
  }

  /// Sizes the picture to fit the screen at the smallest zoom, as after a rotation or a sharper picture arriving.
  private func fit() {
    guard let image = imageView.image else { return }
    minimumZoomScale = 1
    zoomScale = 1
    let fitted = ImageViewerRules.fitted(image.size, in: bounds.size)
    imageView.frame = CGRect(origin: .zero, size: fitted)
    contentSize = fitted
    updateMaximumZoom()
  }
  private func updateMaximumZoom() {
    guard let image = imageView.image else { return }
    let fitted = ImageViewerRules.fitted(image.size, in: bounds.size)
    let pixels = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
    maximumZoomScale = max(zoomScale, ImageViewerRules.maximumZoom(imagePixels: pixels, fitted: fitted, screenScale: traitCollection.displayScale))
  }

  /// Keeps a picture smaller than the screen in its middle.
  private func center() {
    let horizontal = max(0, (bounds.width - contentSize.width) / 2)
    let vertical = max(0, (bounds.height - contentSize.height) / 2)
    let inset = UIEdgeInsets(top: vertical, left: horizontal, bottom: vertical, right: horizontal)
    if contentInset != inset { contentInset = inset }
  }

  func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
  func scrollViewDidZoom(_ scrollView: UIScrollView) { center() }

  @objc private func handleSingleTap() { onSingleTap() }

  @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
    if zoomScale > minimumZoomScale + 0.01 {
      setZoomScale(minimumZoomScale, animated: true)
      return
    }
    let scale = ImageViewerRules.doubleTapZoom(maximum: maximumZoomScale)
    let point = gesture.location(in: imageView)
    let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
    zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
  }

  /// UIKit asks the view a recognizer is attached to before it begins: the swipe to close starts only on an
  /// unzoomed picture, and only for a mostly vertical drag.
  override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
    guard gesture === dismissPan else { return super.gestureRecognizerShouldBegin(gesture) }
    guard zoomScale <= minimumZoomScale + 0.01 else { return false }
    let velocity = dismissPan.velocity(in: superview)
    return abs(velocity.y) > abs(velocity.x)
  }

  @objc private func handleDismissPan(_ gesture: UIPanGestureRecognizer) {
    let translation = gesture.translation(in: superview)
    let height = bounds.height
    switch gesture.state {
    case .changed:
      let progress = ImageViewerRules.dismissProgress(translation: translation.y, height: height)
      let scale = ImageViewerRules.dragScale(progress: progress)
      transform = CGAffineTransform(translationX: translation.x, y: translation.y).scaledBy(x: scale, y: scale)
      onDragProgress(progress)
    case .ended, .cancelled, .failed:
      let velocity = gesture.velocity(in: superview).y
      if gesture.state == .ended,
        ImageViewerRules.shouldDismiss(translation: translation.y, velocity: velocity, height: height) {
        let direction: CGFloat = translation.y == 0 ? (velocity < 0 ? -1 : 1) : (translation.y < 0 ? -1 : 1)
        onDragProgress(1)
        UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
          self.transform = self.transform.translatedBy(x: 0, y: direction * height)
          self.alpha = 0
        } completion: { _ in
          self.onDismiss()
        }
      } else {
        onDragProgress(0)
        UIView.animate(withDuration: 0.35, delay: 0, usingSpringWithDamping: 0.85, initialSpringVelocity: 0,
          options: [.beginFromCurrentState, .allowUserInteraction]) {
          self.transform = .identity
        }
      }
    default: break
    }
  }
}
