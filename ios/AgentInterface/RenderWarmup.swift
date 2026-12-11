#if canImport(UIKit)
  import UIKit

  /// The first text measured in each system font weight and the first SF Symbol drawn load the font
  /// files and the symbol catalog, tens of milliseconds the first home row or chat bubble would
  /// otherwise spend on the main thread. Both caches are process-wide and safe to fill from any
  /// thread, so launch fills them on a background queue while SwiftUI builds the first frame.
  enum RenderWarmup {
    static func start() {
      DispatchQueue.global(qos: .userInitiated).async { warm() }
    }

    /// Measures one line in each weight and draws one symbol. Synchronous, for the queue above.
    static func warm() {
      let bounds = CGSize(width: 320, height: CGFloat.greatestFiniteMagnitude)
      // The app's text is the rounded system design (`.fontDesign(.rounded)`) at body size.
      for weight: UIFont.Weight in [.regular, .medium, .bold] {
        let base = UIFont.systemFont(ofSize: 17, weight: weight)
        let font = base.fontDescriptor.withDesign(.rounded).map { UIFont(descriptor: $0, size: 17) } ?? base
        _ = NSAttributedString(string: "Ag", attributes: [.font: font])
          .boundingRect(with: bounds, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
      }
      let configuration = UIImage.SymbolConfiguration(pointSize: 17, weight: .regular)
      guard let symbol = UIImage(systemName: "xmark", withConfiguration: configuration) else { return }
      let format = UIGraphicsImageRendererFormat()
      format.opaque = false
      _ = UIGraphicsImageRenderer(size: symbol.size, format: format).image { _ in
        symbol.withTintColor(.black, renderingMode: .alwaysOriginal).draw(at: .zero)
      }
    }
  }
#endif
