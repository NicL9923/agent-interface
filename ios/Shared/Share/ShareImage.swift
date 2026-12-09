import UIKit
import ImageIO
import UniformTypeIdentifiers

enum ShareImage {
  /// Single source of truth for the 20 MiB upload limit shared by the app (`UploadRules.maxBytes`) and Share extension.
  static let maxUploadBytes = 20 * 1024 * 1024
  static func prepare(_ data: Data) throws -> (data:Data, ext:String) {
    guard data.count <= Self.maxUploadBytes,let source=CGImageSourceCreateWithData(data as CFData,nil),let identifier=CGImageSourceGetType(source) else { throw CocoaError(.fileReadCorruptFile) }
    let type=UTType(identifier as String)
    if type == .png { return (data,"png") }
    if type == .jpeg { return (data,"jpg") }
    if type == .webP { return (data,"webp") }
    // HEIC and other iOS image representations need a supported upload format.
    // Bound decoding in the extension's smaller memory budget.
    let options:[CFString:Any]=[kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceThumbnailMaxPixelSize:4096,kCGImageSourceCreateThumbnailWithTransform:true]
    guard let thumbnail=CGImageSourceCreateThumbnailAtIndex(source,0,options as CFDictionary),let png=UIImage(cgImage:thumbnail).pngData(),png.count <= Self.maxUploadBytes else { throw CocoaError(.fileReadTooLarge) }
    return (png,"png")
  }
}
