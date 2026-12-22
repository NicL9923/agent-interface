import UIKit
import ImageIO
import UniformTypeIdentifiers

/// The one rule for what an image uploads as, shared by the app and the Share extension. Formats the
/// server takes go as they are. Anything else, such as HEIC, becomes a JPEG, or a PNG when it has
/// transparent pixels: a photo saved as PNG is many times larger. Converting writes only the decoded
/// pixels, turned upright, so EXIF and location stay on the device.
enum ShareImage {
  /// Single source of truth for the 20 MiB upload limit shared by the app (`UploadRules.maxBytes`) and Share extension.
  static let maxUploadBytes = 20 * 1024 * 1024
  /// The longest side a converted image keeps.
  static let maxPixelSize = 4096
  static let jpegQuality = 0.85
  /// Upload formats kept as they are, with the extension each is named with.
  static let kept: [UTType: String] = [.png: "png", .jpeg: "jpg", .webP: "webp", .gif: "gif"]

  static func prepare(_ data: Data) throws -> (data: Data, ext: String) {
    guard data.count <= maxUploadBytes, let source = CGImageSourceCreateWithData(data as CFData, nil),
      let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) })
    else { throw CocoaError(.fileReadCorruptFile) }
    if let ext = kept[type] { return (data, ext) }
    let converted = try converted(source)
    let result = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(result, converted.type.identifier as CFString, 1, nil),
      write(converted, to: destination), result.length <= maxUploadBytes
    else { throw CocoaError(.fileReadTooLarge) }
    return (result as Data, converted.ext)
  }

  /// A decoded image in the format it is to be sent in.
  struct Converted {
    var image: CGImage
    var type: UTType
    var ext: String { ShareImage.kept[type] ?? "png" }
  }

  /// Decodes into a bounded thumbnail, within the extension's smaller memory budget.
  static func converted(_ source: CGImageSource) throws -> Converted {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      kCGImageSourceShouldCacheImmediately: false,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      throw CocoaError(.fileReadCorruptFile)
    }
    return Converted(image: image, type: hasTransparency(image) ? .png : .jpeg)
  }

  static func write(_ converted: Converted, to destination: CGImageDestination) -> Bool {
    let properties = converted.type == .jpeg ? [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary : nil
    CGImageDestinationAddImage(destination, converted.image, properties)
    return CGImageDestinationFinalize(destination)
  }

  /// Encodes an image a paste or share handed over already decoded. `registeredTypes` names what it
  /// was offered as: a PNG, such as a screenshot, stays one, and a photo does not become one.
  static func encode(_ image: UIImage, registeredTypes: [String]) -> Data? {
    if registeredTypes.contains(UTType.png.identifier) || image.cgImage.map(hasTransparency) != false {
      return image.pngData()
    }
    return image.jpegData(compressionQuality: jpegQuality)
  }

  /// Whether any pixel lets something behind it through. Many opaque files carry an alpha channel,
  /// so the pixels are what count.
  static func hasTransparency(_ image: CGImage) -> Bool {
    switch image.alphaInfo {
    case .none, .noneSkipFirst, .noneSkipLast: return false
    default: break
    }
    var alpha = [UInt8](repeating: 0, count: image.width * image.height)
    let drawn = alpha.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(
        data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8,
        bytesPerRow: image.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue)
      else { return false }
      context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
      return true
    }
    // Unreadable keeps the format that cannot lose it.
    return !drawn || alpha.contains { $0 < 255 }
  }
}
