import XCTest

@testable import Descartes

/// Opt-in timings for the bundled WKWebView, with local, synthetic data only.
/// The editing samples include native-to-page evaluation, layout and the return message,
/// not the OS's keyboard event delivery or display scan-out.
final class EditorPerformanceTests: XCTestCase {
  @MainActor func testLocalEditorBudgets() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_BENCHMARK"] == "1")
    let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let id = UUID()
    let long = "# Bench\n" + String(repeating: "- 箇条書きテスト\n", count: 3000)
    let doc = Document(
      id: id, title: "Bench", markdown: long, sha: String(repeating: "1", count: 40))
    let cache = root.appending(path: "cache")
    XCTAssertTrue(NoteCache(directory: cache).store(doc))
    let book = Notebook(
      demo: true,
      store: { text, _ in
        Document(id: UUID(), title: "Test", markdown: text, sha: String(repeating: "2", count: 40))
      }, listFile: root.appending(path: "titles"), getter: { _ in doc },
      noteCacheDirectory: cache, draftDirectory: root.appending(path: "drafts"))
    let launch = Date()
    let editor = try await EditorHarness("# ", book: book)
    let ready = Date().timeIntervalSince(launch) * 1000
    func sample() async throws -> Double {
      var times = [Double]()
      for _ in 0..<25 {
        let started = Date()
        let before = book.text.utf16.count
        _ = try await editor.js(
          """
          window.descartes.focus();
          document.execCommand('insertText', false, '字');
          document.querySelector('.cm-content').offsetHeight
          """)
        try await editor.until("text reflected in Swift") { book.text.utf16.count == before + 1 }
        times.append(Date().timeIntervalSince(started) * 1000)
      }
      return times.sorted()[23]
    }
    let typing = try await sample()
    await book.flush()
    let start = Date()
    book.open(id)
    try await editor.until("cached document drawn") {
      try await editor.js("window.descartes.text().length") as? Int == long.utf16.count
    }
    let cached = Date().timeIntervalSince(start) * 1000
    let longTyping = try await sample()
    await book.flush()
    let titles = (0..<2000).map { Summary(id: UUID(), title: "日誌 メモ \($0)") }
    let searchStart = Date()
    XCTAssertEqual(PickerSheet.filter(titles, query: "メモ 19").count, 111)
    let search = Date().timeIntervalSince(searchStart) * 1000
    print(
      "Editor ms: ready=\(ready) typingP95=\(typing) longTypingP95=\(longTyping) cached=\(cached) search=\(search)"
    )
    // Allow scheduler jitter in this local regression check.
    XCTAssertLessThan(ready, 1000)
    XCTAssertLessThan(typing, 50)
    XCTAssertLessThan(longTyping, 100)
    XCTAssertLessThan(cached, 250)
    XCTAssertLessThan(search, 100)
  }
}
