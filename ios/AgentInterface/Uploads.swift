import CryptoKit
import ImageIO
import Foundation
import UniformTypeIdentifiers

/// What a message attachment may be, the same rules as the web's `src/shared/uploads.ts`.
enum UploadRules {
  static let mimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain"]
  static let maxBytes = ShareImage.maxUploadBytes
  static let chunkBytes = 1024 * 1024
  static let maxAttachments = 10
  static let kinds = "PNG, JPEG, WebP or GIF images, PDFs, or plain text"
  /// Common text formats the picker offers, sent as plain text.
  static let textExtensions = ["txt", "md", "markdown", "csv", "log"]
  /// What the file picker offers. Any text type is accepted and sent as plain text.
  static let pickerTypes: [UTType] = [.png, .jpeg, .webP, .gif, .pdf, .text, .log]

  static func formatBytes(_ bytes: Int) -> String {
    if bytes < 1024 { return "\(bytes) B" }
    if bytes < 1024 * 1024 {
      return "\(Int((Double(bytes) / 1024).rounded(.toNearestOrAwayFromZero))) KB"
    }
    let megabytes = Double(bytes) / 1024 / 1024
    if bytes < 10 * 1024 * 1024 {
      let tenths = Int((megabytes * 10).rounded(.toNearestOrAwayFromZero))
      return "\(tenths / 10).\(tenths % 10) MB"
    }
    return "\(Int(megabytes.rounded(.toNearestOrAwayFromZero))) MB"
  }

  /// The MIME type to upload a file as, or why it cannot be attached.
  static func prepare(name: String, mime: String?, size: Int) -> Result<String, Problem> {
    let name = name.isEmpty ? "Untitled file" : name
    let type = (mime ?? "").split(separator: ";", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
    let ext = name.contains(".") ? (name.split(separator: ".").last.map { String($0).lowercased() } ?? "") : ""
    var prepared = type
    if !mimeTypes.contains(type) {
      guard type.hasPrefix("text/") || (type.isEmpty && textExtensions.contains(ext)) else {
        return .failure(Problem(message: "\(name) can't be attached. Use \(kinds)."))
      }
      prepared = "text/plain"
    }
    if size > maxBytes {
      return .failure(Problem(message: "\(name) is \(formatBytes(size)). Each attachment can be up to \(formatBytes(maxBytes))."))
    }
    return .success(prepared)
  }
  /// The MIME type iOS knows for a file, empty when it has none, as a browser reports it.
  static func mime(of url: URL, contentType: UTType?) -> String {
    (contentType ?? UTType(filenameExtension: url.pathExtension))?.preferredMIMEType ?? ""
  }
  struct Problem: Error, Equatable { var message: String }

  /// Pasted images and new photos get a name worth reading in the chat, like the web's
  /// "Pasted image 14.03.22.png". A second image from the same moment gets " (2)".
  static func imageName(_ prefix: String, at date: Date, index: Int, ext: String) -> String {
    let parts = Calendar.current.dateComponents([.hour, .minute, .second], from: date)
    let time = [parts.hour, parts.minute, parts.second].map { String(format: "%02d", $0 ?? 0) }.joined(separator: ".")
    return "\(prefix) \(time)\(index > 0 ? " (\(index + 1))" : "").\(ext)"
  }
  /// The web's attachment chip label: PDF, Image, or the file's extension.
  static func kindLabel(name: String, mime: String) -> String {
    if mime == "application/pdf" { return "PDF" }
    if mime.hasPrefix("image/") { return "Image" }
    guard name.contains("."), let ext = name.split(separator: ".").last else { return "Text" }
    return String(ext.uppercased().prefix(4))
  }
}

struct UploadReceipt: Decodable, Sendable {
  let offset: Int
  let file: FileRef?
}

enum UploadSource: Sendable {
  case file(URL)
  case bytes(Data)

  nonisolated func size() throws -> Int {
    switch self {
    case .file(let url):
      guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else { throw CocoaError(.fileReadUnknown) }
      return size
    case .bytes(let data): return data.count
    }
  }

  nonisolated func read(_ range: Range<Int>) throws -> Data {
    switch self {
    case .bytes(let data):
      return data.subdata(in: (data.startIndex + range.lowerBound)..<(data.startIndex + range.upperBound))
    case .file(let url):
      let reader = try FileHandle(forReadingFrom: url)
      defer { try? reader.close() }
      try reader.seek(toOffset: UInt64(range.lowerBound))
      var bytes = Data()
      while bytes.count < range.count {
        try Task.checkCancellation()
        guard let part = try reader.read(upToCount: range.count - bytes.count), !part.isEmpty else {
          throw CocoaError(.fileReadCorruptFile)
        }
        bytes.append(part)
      }
      return bytes
    }
  }

  @concurrent nonisolated func checksums(size: Int) async throws -> String {
    var checksums: [String] = []
    for start in stride(from: 0, to: size, by: UploadRules.chunkBytes) {
      try Task.checkCancellation()
      let bytes = try read(start..<min(start + UploadRules.chunkBytes, size))
      checksums.append(SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
    }
    return checksums.joined(separator: ",")
  }
}

enum UploadStatus: Equatable { case queued, uploading, processing, failed }

/// Portrait input can be a full-size photo; only a bounded thumbnail leaves the device.
enum PortraitUpload {
  static let maxInputBytes = 15 * 1024 * 1024
  static func prepare(_ data: Data) throws -> Data {
    guard data.count <= maxInputBytes else {
      throw APIError(message: "Choose a portrait no larger than 15 MB.", status: 400)
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 512,
      ] as CFDictionary) else {
      throw APIError(message: "This portrait couldn't be read. Choose another image.", status: 400)
    }
    let result = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(result, UTType.png.identifier as CFString, 1, nil) else {
      throw APIError(message: "This portrait couldn't be processed. Try again.", status: 400)
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination), result.length <= 2_000_000 else {
      throw APIError(message: "This portrait couldn't be compressed. Choose another image.", status: 400)
    }
    return result as Data
  }
}

/// A picked image on disk made ready to upload without ever being read into memory whole: a 48 MP
/// photo is tens of megabytes as `Data` and several times that decoded. Formats the server takes
/// move into place as they are; others, such as HEIC, are decoded from the file by ImageIO straight
/// into a bounded thumbnail and written out, by the same rule as `ShareImage.prepare`.
enum UploadImageFile {
  /// The longest side a converted image keeps, as the share extension's conversion.
  static let maxPixelSize = ShareImage.maxPixelSize

  /// Moves or converts the image at `source` into `directory`, named by `name` from its extension.
  /// Throws `fileReadTooLarge` for an image over the upload limit and `fileReadCorruptFile` for a
  /// file ImageIO cannot read. `source` is gone afterwards when it was moved; the caller owns it otherwise.
  static func prepare(_ source: URL, into directory: URL, name: (String) -> String) throws -> (url: URL, name: String, size: Int) {
    let size = try source.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    guard size <= UploadRules.maxBytes else { throw CocoaError(.fileReadTooLarge) }
    guard let image = CGImageSourceCreateWithURL(source as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
      let identifier = CGImageSourceGetType(image), let type = UTType(identifier as String)
    else { throw CocoaError(.fileReadCorruptFile) }
    if let ext = ShareImage.kept[type] {
      let named = name(ext), target = directory.appendingPathComponent(named)
      do { try FileManager.default.moveItem(at: source, to: target) } catch { try FileManager.default.copyItem(at: source, to: target) }
      return (target, named, size)
    }
    let converted = try ShareImage.converted(image)
    let named = name(converted.ext), target = directory.appendingPathComponent(named)
    guard let destination = CGImageDestinationCreateWithURL(target as CFURL, converted.type.identifier as CFString, 1, nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    guard ShareImage.write(converted, to: destination) else {
      try? FileManager.default.removeItem(at: target)
      throw CocoaError(.fileWriteUnknown)
    }
    let written = (try? target.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard written <= UploadRules.maxBytes else {
      try? FileManager.default.removeItem(at: target)
      throw CocoaError(.fileReadTooLarge)
    }
    return (target, named, written)
  }
}
