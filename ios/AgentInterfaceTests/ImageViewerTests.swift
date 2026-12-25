import Photos
import UIKit
import XCTest
@testable import AgentInterface

/// The full-screen image viewer and Save to Photos.
@MainActor final class ImageViewerTests: XCTestCase {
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
}
