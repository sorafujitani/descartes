import AppKit
import SwiftUI
import WebKit

/// The note editor is the web app's CodeMirror editor (apps/web/editor.html), loaded into a
/// WKWebView with optional Vim keys. Swift owns the document
/// (loading, saving, autosave); the page owns editing.
///
/// `descartes-editor://app/…` serves the built editor files and, under `asset/`, note images
/// fetched with the Mac app's Access credentials. Nothing else is loaded into the page.
@MainActor final class EditorScheme: NSObject, WKURLSchemeHandler {
  static let scheme = "descartes-editor"
  static let page = URL(string: "descartes-editor://app/editor.html")!
  /// The page may only load its own files and note images; Markdown is never rendered as HTML.
  static let policy =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; "
    + "font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'"
  let root: URL
  let images: (String) async throws -> Data
  private var stopped = Set<ObjectIdentifier>()

  init(root: URL, images: @escaping (String) async throws -> Data) {
    self.root = root.standardizedFileURL
    self.images = images
  }
  /// The editor built into the app bundle, or the development build next to the sources.
  static func bundledRoot() -> URL? {
    let fileManager = FileManager.default
    if let url = Bundle.main.resourceURL?.appending(path: "Editor"),
      fileManager.fileExists(atPath: url.appending(path: "editor.html").path)
    {
      return url
    }
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<4 { url.deleteLastPathComponent() }  // …/apps
    url = url.appending(path: "web/dist-editor")
    return fileManager.fileExists(atPath: url.appending(path: "editor.html").path) ? url : nil
  }
  static func mimeType(_ path: String) -> String {
    switch (path as NSString).pathExtension.lowercased() {
    case "html": "text/html; charset=utf-8"
    case "js": "text/javascript; charset=utf-8"
    case "css": "text/css; charset=utf-8"
    case "svg": "image/svg+xml"
    case "png": "image/png"
    case "jpg", "jpeg": "image/jpeg"
    case "webp": "image/webp"
    case "woff2": "font/woff2"
    case "wasm": "application/wasm"
    default: "application/octet-stream"
    }
  }
  /// The file for a request path, never outside the editor directory.
  func file(for path: String) -> URL? {
    let relative = path.hasPrefix("/") ? String(path.dropFirst()) : path
    guard !relative.isEmpty, !relative.contains("..") else { return nil }
    let url = root.appending(path: relative).standardizedFileURL
    return url.path.hasPrefix(root.path + "/") ? url : nil
  }
  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    guard let url = task.request.url, url.host == "app" else {
      return task.didFailWithError(URLError(.badURL))
    }
    let path = url.path
    if path.hasPrefix("/asset/") {
      // Only names produced by the notebook's attachment endpoint carry credentials.
      let name = String(path.dropFirst("/asset/".count))
      guard API.isAssetName(name) else {
        return task.didFailWithError(URLError(.fileDoesNotExist))
      }
      let id = ObjectIdentifier(task)
      Task { @MainActor in
        let result = await Result { try await self.images(name) }
        guard self.stopped.remove(id) == nil else { return }
        switch result {
        case .success(let data): self.respond(task, url: url, data: data, type: Self.mimeType(name))
        case .failure(let error): task.didFailWithError(error)
        }
      }
      return
    }
    guard let file = file(for: path), let data = try? Data(contentsOf: file) else {
      return task.didFailWithError(URLError(.fileDoesNotExist))
    }
    respond(task, url: url, data: data, type: Self.mimeType(file.path))
  }
  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
    stopped.insert(ObjectIdentifier(task))
  }
  private func respond(_ task: WKURLSchemeTask, url: URL, data: Data, type: String) {
    var headers = ["Content-Type": type, "Cache-Control": "no-store"]
    if type.hasPrefix("text/html") { headers["Content-Security-Policy"] = Self.policy }
    let response = HTTPURLResponse(
      url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
    task.didReceive(response)
    task.didReceive(data)
    task.didFinish()
  }
}

private extension Result where Failure == Error {
  init(catching body: () async throws -> Success) async {
    do { self = .success(try await body()) } catch { self = .failure(error) }
  }
}

enum VimMode: String {
  case normal, insert, visual, linewise, blockwise, replace

  var label: String {
    switch self {
    case .linewise: return "VISUAL LINE"
    case .blockwise: return "VISUAL BLOCK"
    default: return rawValue.uppercased()
    }
  }
}

/// Connects a Notebook to the editor page. Created once per notebook; menus send commands here.
@MainActor final class EditorBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate,
  WKUIDelegate
{
  private(set) weak var webView: WKWebView?
  weak var book: Notebook?
  /// The page has loaded and `window.descartes` exists.
  private(set) var ready = false
  private var shownRevision = -1
  private var awaitingSnapshot = false
  private var shownOptions: [String: AnyHashable] = [:]
  private var focusRequest = 0
  /// Called with each message for tests.
  var observe: ((String) -> Void)?
  var openExternal: (URL) -> Void = { NSWorkspace.shared.open($0) }
  /// One image cache per API origin, kept for the run. Memory and disk hits need no credentials;
  /// each download reads them again (`ImageCache.make`), so fixing them needs no restart.
  private var imageCaches: [URL: ImageCache] = [:]
  /// The origin read for the first image, updated when a download finds that it has changed.
  private var imageOrigin: URL?

  /// `images` loads note images; tests replace it, the app uses the notebook API.
  func makeWebView(demo: Bool, images: ((String) async throws -> Data)? = nil) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    if let root = EditorScheme.bundledRoot() {
      configuration.setURLSchemeHandler(
        EditorScheme(root: root, images: images ?? { try await self.image($0, demo: demo) }),
        forURLScheme: EditorScheme.scheme)
    }
    configuration.userContentController.add(WeakHandler(self), name: "descartes")
    configuration.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.setValue(false, forKey: "drawsBackground")
    view.underPageBackgroundColor = .clear
    view.navigationDelegate = self
    view.uiDelegate = self
    view.allowsMagnification = false
    view.setAccessibilityLabel("Markdown本文")
    webView = view
    ready = false
    if EditorScheme.bundledRoot() != nil {
      view.load(URLRequest(url: EditorScheme.page))
    } else {
      view.loadHTMLString(
        "<p style='color:#e1e4e8;font:14px -apple-system;padding:20px'>"
          + "エディタが見つかりません。pnpm build:macos で作り直してください。</p>", baseURL: nil)
    }
    return view
  }

  /// Missing credentials fail this request and are read again for the next one.
  private func image(_ name: String, demo: Bool) async throws -> Data {
    let origin = try imageOrigin ?? API(demo: demo).origin
    do {
      return try await imageCache(for: origin, demo: demo).image(name)
    } catch let changed as ImageCache.OriginChanged {
      // The settings now name another origin: its own cache serves this and later images.
      return try await imageCache(for: changed.origin, demo: demo).image(name)
    }
  }
  private func imageCache(for origin: URL, demo: Bool) -> ImageCache {
    imageOrigin = origin
    if let cache = imageCaches[origin] { return cache }
    let cache = ImageCache.make(origin: origin, demo: demo)
    imageCaches[origin] = cache
    return cache
  }

  /// Pushes the current note, editor options and focus requests to the page.
  func sync() {
    guard ready, let book else { return }
    if shownRevision != book.revision {
      shownRevision = book.revision
      awaitingSnapshot = false
      // The page puts the caret below the title (after "# " in a new note).
      call("load", book.text, NSNull(), book.revision)
    }
    let options: [String: AnyHashable] = [
      "readOnly": book.busy, "raw": book.source,
      "zoom": book.zoom, "vimEnabled": book.vimEnabled,
    ]
    if options != shownOptions {
      shownOptions = options
      call("configure", options)
    }
    if focusRequest != book.focusRequest {
      focusRequest = book.focusRequest
      focus()
    }
  }
  func focus() {
    guard let webView else { return }
    webView.window?.makeFirstResponder(webView)
    call("focus")
  }
  /// Runs an editing command (bold, task, undo, …) in the page.
  func run(_ command: String) { call("command", command) }
  func find(_ action: String) { call("find", action) }
  func evaluate(_ script: String) async throws -> Any? {
    guard let webView else { return nil }
    return try await webView.evaluateJavaScript(script)
  }
  private func call(_ function: String, _ arguments: Any...) {
    guard ready, let webView,
      let data = try? JSONSerialization.data(
        withJSONObject: arguments, options: [.fragmentsAllowed]),
      let json = String(data: data, encoding: .utf8)
    else { return }
    webView.evaluateJavaScript("window.descartes?.\(function)(...\(json))")
  }

  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    guard let body = message.body as? [String: Any], let type = body["type"] as? String else {
      return
    }
    switch type {
    case "ready":
      ready = true
      shownRevision = -1
      shownOptions = [:]
      focusRequest = -1
      sync()
    case "change":
      // A queued message from the previous page or document must not edit the new note.
      guard message.webView === webView, let book, body["revision"] as? Int == book.revision
      else { break }
      if let markdown = body["markdown"] as? String {
        awaitingSnapshot = false
        book.text = markdown
      } else if !awaitingSnapshot {
        let previous = book.text as NSString
        guard let from = body["from"] as? Int, let to = body["to"] as? Int,
          let insert = body["insert"] as? String, body["length"] as? Int == previous.length,
          from >= 0, from <= to, to <= previous.length
        else {
          awaitingSnapshot = true
          call("snapshot")
          break
        }
        book.text = previous.replacingCharacters(in: NSRange(location: from, length: to - from), with: insert)
      } else { break }
      // Checking a box saves right away, like the web app.
      if body["persist"] as? Bool == true { book.autosave() }
    case "vim-error":
      book?.vimEnabled = false
      book?.message = "Vimを読み込めませんでした。通常の編集に戻ります。"
      sync()
    case "vim-mode":
      if let book, book.vimEnabled, let raw = body["mode"] as? String,
        let mode = VimMode(rawValue: raw), book.vimMode != mode
      {
        book.vimMode = mode
      }
    case "save":
      if let book, book.vimEnabled, !book.busy, !book.picking { book.save() }
    default: break
    }
    observe?(type)
  }
  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    guard let url = action.request.url else { return decisionHandler(.cancel) }
    if url.scheme == EditorScheme.scheme || url.scheme == "about" {
      return decisionHandler(.allow)
    }
    // External links open in the browser; the editor page never navigates away.
    if ["http", "https"].contains(url.scheme) { openExternal(url) }
    decisionHandler(.cancel)
  }
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let url = action.request.url, ["http", "https"].contains(url.scheme) {
      openExternal(url)
    }
    return nil
  }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    // Reload the editor and show the notebook's current text again.
    ready = false
    webView.load(URLRequest(url: EditorScheme.page))
  }
}

/// WKUserContentController retains its handlers; this breaks the cycle.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
  weak var target: (any WKScriptMessageHandler)?
  init(_ target: any WKScriptMessageHandler) { self.target = target }
  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage
  ) {
    target?.userContentController(controller, didReceive: message)
  }
}

struct Editor: NSViewRepresentable {
  @ObservedObject var book: Notebook
  func makeNSView(context: Context) -> WKWebView {
    book.editor.book = book
    return book.editor.makeWebView(demo: book.demo)
  }
  func updateNSView(_ view: WKWebView, context: Context) { book.editor.sync() }
}
