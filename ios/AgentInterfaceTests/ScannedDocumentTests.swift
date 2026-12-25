import PDFKit
import UIKit
import XCTest
@testable import AgentInterface

/// The PDF built from scanned document pages.
@MainActor final class ScannedDocumentTests: XCTestCase {
  func testScannedDocumentPDFBuildsValidMultiPagePDFAndEnforcesBounds() throws {
    XCTAssertThrowsError(try ScannedDocumentPDF.build(images: [])) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .empty)
    }

    func solidImage(_ color: UIColor) -> UIImage {
      UIGraphicsImageRenderer(size: CGSize(width: 200, height: 260)).image { ctx in
        color.setFill()
        ctx.fill(CGRect(x: 0, y: 0, width: 200, height: 260))
      }
    }
    let pdfData = try ScannedDocumentPDF.build(images: [solidImage(.white), solidImage(.systemTeal)])
    let document = try XCTUnwrap(PDFDocument(data: pdfData))
    XCTAssertEqual(document.pageCount, 2)

    // Rejects scans that exceed max page count or byte limit.
    XCTAssertThrowsError(try ScannedDocumentPDF.build(pageCount: ScannedDocumentPDF.maxPages + 1) { _ in solidImage(.white) }) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .tooLarge)
    }
    XCTAssertThrowsError(try ScannedDocumentPDF.build(images: [solidImage(.white)], maxBytes: 10)) { error in
      XCTAssertEqual(error as? ScannedDocumentPDF.BuildError, .tooLarge)
    }

    let filename = ScannedDocumentPDF.filename(at: Date(timeIntervalSince1970: 1_800_000_000))
    XCTAssertTrue(filename.hasPrefix("Scan "))
    XCTAssertTrue(filename.hasSuffix(".pdf"))
  }
}
