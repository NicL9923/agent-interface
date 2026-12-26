import SwiftUI
import UIKit
import WebKit

struct InlineDocument: Decodable, Hashable {
  static let maxBytes = 100_000
  static let maxDraftLength = 4_000
  var version: Int
  var title: String
  var html: String
  static func parse(_ source: String) -> InlineDocument? {
    guard source.utf16.count <= maxBytes, let data = source.data(using: .utf8),
      let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      Set(raw.keys) == ["version", "title", "html"],
      var doc = try? JSONDecoder().decode(Self.self, from: data), doc.version == 1
    else { return nil }
    let trimmedTitle = JS.trim(doc.title)
    guard !trimmedTitle.isEmpty, doc.title.utf16.count <= 200, !JS.trim(doc.html).isEmpty else { return nil }
    doc.title = trimmedTitle
    return doc
  }
  /// Strips non-printable control characters (keeping tabs, newlines, and carriage returns), trims,
  /// and caps by UTF-16 code units AFTER cleaning. Never auto-sent; only prefills the composer.
  static func sanitizeDraft(_ raw: String) -> String? {
    let filtered = String(raw.unicodeScalars.filter { scalar in
      let v = scalar.value
      return v == 9 || v == 10 || v == 13 || (v >= 0x20 && v != 0x7F)
    })
    let cleaned = JS.trim(filtered)
    guard !cleaned.isEmpty else { return nil }
    if cleaned.utf16.count <= maxDraftLength { return cleaned }
    let utf16 = cleaned.utf16
    let cut = utf16.index(utf16.startIndex, offsetBy: maxDraftLength)
    if let exact = String(utf16[..<cut]) { return exact }
    // Avoid splitting a surrogate pair when the UTF-16 limit falls between code units.
    return String(utf16[..<utf16.index(before: cut)]) ?? String(cleaned.prefix(maxDraftLength))
  }
}

struct InlineUiView: View {
  var document: InlineDocument
  var outputSource: OutputSource? = nil
  @Environment(AppStore.self) private var store: AppStore?
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  static let initialHeight: CGFloat = 240
  @State private var height: CGFloat = InlineUiView.initialHeight
  @State private var generation = 0
  @State private var source = false
  @State private var failed = false
  @State private var expanded = false
  @State private var copiedSource = false
  /// Whether the view has measured itself once. Until then a calm placeholder covers it, so the transcript never shows a
  /// blank frame that then jumps to the content's height.
  @State private var ready = false
  /// The view a person chose to run. Another document in the same place waits for its own tap.
  @State private var started: InlineDocument?
  private var running: Bool { started == document }
  @AccessibilityFocusState private var titleFocused: Bool
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !running {
        VStack(alignment: .leading, spacing: 10) {
          Text("This interactive view runs code from the reply, which can reach the internet.")
            .font(.subheadline).fixedSize(horizontal: false, vertical: true)
          Button("Run view") { run() }
            .buttonStyle(.accentProminent).accessibilityIdentifier("inlineUiRun")
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.line))
      } else if failed {
        Text("This view couldn't load. Try resetting it or inspect its source.").font(.caption)
      } else {
        InlineWebView(document: document, dark: scheme == .dark, failed: $failed, onSize: resize, onDraft: handleDraft)
          .id(document).id(generation).frame(height: height)
          .opacity(ready ? 1 : 0)
          .overlay {
            if !ready {
              RoundedRectangle(cornerRadius: 12).fill(Palette.line.opacity(0.25))
                .overlay { ProgressView().controlSize(.small) }
                .transition(.opacity).accessibilityHidden(true)
            }
          }
          // A view that never reports a size, such as an empty one, still shows after a moment.
          .task(id: generation) {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled && !ready { reveal() }
          }
      }
      HStack(spacing: 12) {
        Text("\(document.title) · Generated view").font(.caption).foregroundStyle(Palette.secondaryText)
          .accessibilityFocused($titleFocused)
        Spacer()
        if running {
          Button { expanded = true } label: {
            Label("Full screen", systemImage: "arrow.up.left.and.arrow.down.right")
              .frame(minHeight: 44).contentShape(Rectangle())
          }.font(.caption).accessibilityIdentifier("inlineUiExpand")
          Button { reset() } label: {
            Text("Reset view").frame(minHeight: 44).contentShape(Rectangle())
          }.font(.caption)
        }
      }
      DisclosureGroup(isExpanded: $source) {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Spacer()
            Button {
              UIPasteboard.general.string = document.html
              copiedSource = true
              AccessibilityNotification.Announcement("Source copied.").post()
            } label: {
              Label(copiedSource ? "Copied" : "Copy source", systemImage: copiedSource ? "checkmark" : "doc.on.doc")
            }.buttonStyle(.bordered).controlSize(.small).accessibilityIdentifier("inlineUiCopySource")
          }
          ScrollView { Text(document.html).font(.system(.caption, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }.frame(maxHeight: 300)
        }
      } label: { TouchLabel("View source") }.font(.caption)
    }
    .sensoryFeedback(.selection, trigger: copiedSource) { _, now in now }
    .task(id: copiedSource) {
      guard copiedSource else { return }
      try? await Task.sleep(for: .seconds(2))
      if !Task.isCancelled { copiedSource = false }
    }
    .onChange(of: document) { expanded = false }
    .sheet(isPresented: $expanded) {
      NavigationStack {
        Group {
          if running {
            InlineWebView(document: document, dark: scheme == .dark, failed: $failed, fullscreen: true, onDraft: handleDraft)
              .id(document).id(generation)
          }
        }
          .navigationTitle(document.title)
          .navigationBarTitleDisplayMode(.inline)
          .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { expanded = false } } }
      }.presentationDragIndicator(.visible)
    }
  }
  /// The first measurement lands under the placeholder at once; later ones ease the transcript to the new height.
  private func resize(_ value: CGFloat) {
    guard ready else {
      height = value
      reveal()
      return
    }
    guard value != height else { return }
    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { height = value }
  }
  private func reveal() {
    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { ready = true }
  }
  private func run() {
    reset()
    started = document
    // The button goes away, so VoiceOver moves to what the view is called.
    titleFocused = true
  }
  private func reset() {
    height = Self.initialHeight
    ready = false
    failed = false
    generation += 1
  }
  private func handleDraft(_ text: String) {
    expanded = false
    store?.addOutputDraft(text, source: outputSource)
  }
}

struct InlineWebView: UIViewRepresentable {
  var document: InlineDocument
  var dark: Bool
  @Binding var failed: Bool
  var fullscreen = false
  /// The content's measured height, clamped, as it changes. Full screen fills the sheet instead.
  var onSize: ((CGFloat) -> Void)? = nil
  var onDraft: ((String) -> Void)? = nil
  static func clampedHeight(_ value: Double) -> CGFloat { CGFloat(min(1600, max(80, value))) }
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.userContentController.add(context.coordinator, name: "size")
    config.userContentController.add(context.coordinator, name: "draft")
    let web = WKWebView(frame: .zero, configuration: config)
    web.allowsLinkPreview = false
    web.isOpaque = false; web.backgroundColor = .clear
    web.scrollView.backgroundColor = .clear
    if !fullscreen {
      // Sized to its content, an inline view has nothing to scroll, so a vertical swipe over it scrolls the transcript.
      web.scrollView.isScrollEnabled = false
      web.scrollView.bounces = false
    }
    web.navigationDelegate = context.coordinator
    web.loadHTMLString(page, baseURL: nil)
    return web
  }
  func updateUIView(_ web: WKWebView, context: Context) {
    context.coordinator.parent = self
    if context.coordinator.dark != dark {
      context.coordinator.dark = dark
      web.evaluateJavaScript("document.documentElement.style.colorScheme='\(dark ? "dark" : "light")';document.querySelector('iframe').contentWindow.postMessage({type:'theme',dark:\(dark)}, '*')")
    }
  }
  static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
    web.stopLoading()
    web.configuration.userContentController.removeScriptMessageHandler(forName: "size")
    web.configuration.userContentController.removeScriptMessageHandler(forName: "draft")
  }
  private var page: String {
    let policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; frame-src 'none'; connect-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    let inner = """
    <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="\(policy)"><style>html{color-scheme:light;--background:#faf8f2;--foreground:#282c27;--muted-foreground:#697268;--card:#fffdf7;--border:#d9ded2;--primary:#246f59;--primary-foreground:#faf8f2;--radius:12px;color:var(--foreground);font:15px system-ui;background:transparent}html.dark{color-scheme:dark;--background:#1b211e;--foreground:#f1efdf;--muted-foreground:#a6b4a7;--card:#222c25;--border:#3a483d;--primary:#8bd2b2;--primary-foreground:#1b211e}body{margin:0;display:flow-root;overflow-wrap:anywhere}*{box-sizing:border-box}img,svg,canvas{max-width:100%}button,input,select,textarea{font:inherit}input,select,textarea{max-width:100%}</style><script>document.documentElement.classList.toggle('dark',\(dark));addEventListener('message',e=>{if(e.source===parent&&e.data?.type==='theme')document.documentElement.classList.toggle('dark',e.data.dark)});addEventListener('DOMContentLoaded',()=>{let last=0;new ResizeObserver(()=>{requestAnimationFrame(()=>{const h=Math.ceil(document.body.getBoundingClientRect().height);if(h!==last){last=h;parent.postMessage({height:h},'*')}})}).observe(document.body)})</script></head><body>\(document.html)</body></html>
    """
    let escaped = inner.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "<", with: "&lt;")
    return """
    <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="\(policy.replacingOccurrences(of: "frame-src 'none'", with: "frame-src about:"))"><style>html,body{margin:0;background:transparent;color-scheme:\(dark ? "dark" : "light")}\(frameStyle)</style></head><body><iframe sandbox="allow-scripts" title="Interactive content" srcdoc="\(escaped)"></iframe><script>addEventListener('message',e=>{const f=document.querySelector('iframe');if(e.source!==f.contentWindow)return;if(Number.isFinite(e.data?.height)){\(fullscreen ? "" : "f.style.height=e.data.height+'px';")webkit.messageHandlers.size.postMessage(e.data.height)}if(e.data?.type==='wildbots-draft'&&typeof e.data.text==='string')webkit.messageHandlers.draft.postMessage(e.data.text.slice(0,\(InlineDocument.maxBytes)))})</script></body></html>
    """
  }
  /// Full screen fills the sheet. Inline, the frame takes the height its content reports, so content sized in `vh`
  /// cannot grow the frame that defines its own viewport.
  private var frameStyle: String {
    fullscreen
      ? "iframe{width:100%;height:100vh;border:0;display:block}"
      : "html,body{height:100%;overflow:hidden}iframe{width:100%;height:100%;border:0;display:block}"
  }
  final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    var parent: InlineWebView
    var dark: Bool
    var terminatedWithoutLoad = false
    init(_ parent: InlineWebView) { self.parent = parent; dark = parent.dark }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.frameInfo.isMainFrame else { return }
      if message.name == "size" {
        guard !parent.fullscreen, let value = message.body as? Double, value.isFinite else { return }
        parent.onSize?(InlineWebView.clampedHeight(value))
      } else if message.name == "draft" {
        guard let raw = message.body as? String, let text = InlineDocument.sanitizeDraft(raw) else { return }
        parent.onDraft?(text)
      }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
      // Only the initial local document and its sandboxed srcdoc may load.
      let url = action.request.url?.absoluteString ?? ""
      decisionHandler(action.navigationType == .other && ["about:blank", "about:srcdoc"].contains(url) ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      terminatedWithoutLoad = false
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { parent.failed = true }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
      if terminatedWithoutLoad {
        parent.failed = true
      } else {
        terminatedWithoutLoad = true
        webView.loadHTMLString(parent.page, baseURL: nil)
      }
    }
  }
}
