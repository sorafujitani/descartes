import SwiftUI
import XCTest

@testable import Descartes

final class NotebookTests: XCTestCase {
  @MainActor func testTitleAndNewDraft() {
    let book = Notebook(demo: true)
    XCTAssertFalse(book.dirty)
    book.text = "# メモ\n\n## Notes\n"
    XCTAssertEqual(book.title, "メモ")
    XCTAssertTrue(book.dirty)
  }
  @MainActor func testEditorRoundTripWithTheWorker() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1")
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    _ = NSApplication.shared
    let book = Notebook(demo: true)
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 900, height: 650), styleMask: [.titled, .resizable],
      backing: .buffered, defer: false)
    window.contentView = NSHostingView(rootView: NoteWindow(book: book))
    window.displayIfNeeded()
    func until(_ what: String, _ condition: () async throws -> Bool) async throws {
      for _ in 0..<500 {
        if try await condition() { return }
        try await Task.sleep(nanoseconds: 20_000_000)
      }
      XCTFail("Timed out: " + what)
    }
    func settle() async throws { try await until("idle") { !book.busy && !book.saving } }
    func text() async throws -> String? {
      try await book.editor.evaluate("window.descartes.text()") as? String
    }
    try await until("editor ready") { book.editor.ready }
    let view = try XCTUnwrap(book.editor.webView)
    XCTAssertGreaterThan(view.frame.width, 850)
    XCTAssertGreaterThan(view.frame.height, 550)
    let draft = "# Editor round trip\n日本語"
    _ = try await book.editor.evaluate(
      "window.descartes.focus(); window.descartes.select(0, window.descartes.text().length);"
        + "document.execCommand('insertText', false, \(String(reflecting: draft)))")
    try await until("typed") { book.text == draft }
    book.save()
    try await until("saved") { book.base?.markdown == draft }
    try await settle()
    let original = try XCTUnwrap(book.base)
    book.new()
    try await until("new note") { try await text() == "# " }
    book.open(original.id)
    try await settle()
    try await until("reopened") { try await text() == draft }
    let api = try API(demo: true)
    _ = try await api.save(draft + " remote", base: original)
    _ = try await book.editor.evaluate(
      "window.descartes.focus();"
        + "window.descartes.select(window.descartes.text().length, window.descartes.text().length);"
        + "document.execCommand('insertText', false, ' local')")
    try await until("typed") { book.text == draft + " local" }
    book.save()
    try await until("conflict reported") { book.message.contains("競合") }
    try await settle()
    XCTAssertTrue(book.dirty)
    XCTAssertTrue(book.message.contains("競合"))
    let shown = try await text()
    XCTAssertEqual(shown, draft + " local")
  }
  @MainActor func testWorkerImageAppearsInTheEditor() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1")
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let data = try XCTUnwrap(
      Data(
        base64Encoded:
          "iVBORw0KGgoAAAANSUhEUgAAADwAAAAoCAIAAAAt2Q6oAAAATUlEQVR4nO3OAQkAMBDEsPNv+iejHRQiILvtO/ygtBg/KC3GD0qL8YPSYvygtBg/KC3GD0qL8YPSYvygtBg/KC3GD0qL8YPSYvygtNgDHypXKIKLo1cAAAAASUVORK5CYII="
      ))
    let api = try API(demo: true)
    var upload = URLRequest(url: api.origin.appending(path: "api/assets"))
    upload.httpMethod = "POST"
    upload.httpBody = data
    upload.setValue("1", forHTTPHeaderField: "X-Descartes-Write")
    let (body, _) = try await URLSession.shared.data(for: upload)
    let path = try XCTUnwrap(JSONDecoder().decode([String: String].self, from: body)["path"])
    // The editor fetches it through the app's authenticated asset path (no injected loader).
    let editor = try await EditorHarness("# T\n![スクリーンショット](" + path + ")")
    try await editor.until("the uploaded image is decoded") {
      try await editor.js(
        "(() => { const i = document.querySelector('img.cm-note-image');"
          + " return !!i && i.complete && i.naturalWidth === 60 })()") as? Bool == true
    }
    XCTAssertEqual(editor.book.text, "# T\n![スクリーンショット](" + path + ")")
  }

  @MainActor func testWorkerDeleteConfirmsAndRejectsStaleVersions() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1")
    let listFile = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
      .appending(path: "titles.json")
    defer { try? FileManager.default.removeItem(at: listFile.deletingLastPathComponent()) }
    let book = Notebook(demo: true, listFile: listFile)
    book.timing.idle = .seconds(60)
    let api = try API(demo: true)
    func settle() async throws {
      let deadline = ContinuousClock.now + .seconds(3)
      while book.busy || book.refreshing {
        guard ContinuousClock.now < deadline else { return XCTFail("Timed out") }
        try await Task.sleep(for: .milliseconds(10))
      }
    }
    let original = "# Delete test \(UUID())"
    book.text = original
    let saved = await book.flush()
    XCTAssertTrue(saved)
    let document = try XCTUnwrap(book.base)
    book.refreshList()
    try await settle()
    XCTAssertTrue(book.items.contains { $0.id == document.id })

    book.text += "\nlocal draft"
    let draft = book.text
    await book.deleteCurrent { shown, dirty in
      XCTAssertEqual(shown.title, document.title)
      XCTAssertTrue(dirty)
      return false
    }
    XCTAssertEqual(book.text, draft)
    let afterCancel = try await api.get(document.id)
    XCTAssertEqual(afterCancel.sha, document.sha)

    let remote = try await api.save(original + "\nremote edit", base: document)
    await book.deleteCurrent { _, _ in true }
    XCTAssertEqual(book.text, draft)
    XCTAssertTrue(book.paused)
    XCTAssertTrue(book.message.contains("更新されています"))
    let afterConflict = try await api.get(document.id)
    XCTAssertEqual(afterConflict.sha, remote.sha)

    book.text = original
    book.open(document.id)
    try await settle()
    XCTAssertEqual(book.base?.sha, remote.sha)
    await book.deleteCurrent { _, _ in true }
    XCTAssertNil(book.base)
    XCTAssertEqual(book.text, "# ")
    XCTAssertFalse(book.items.contains { $0.id == document.id })
    let cached = try JSONDecoder().decode(TitleList.self, from: Data(contentsOf: listFile))
    XCTAssertFalse(cached.items.contains { $0.id == document.id })
    do {
      _ = try await api.get(document.id)
      XCTFail("Expected the note to be gone")
    } catch let problem as Problem {
      XCTAssertEqual(problem.status, 404)
    }
  }

  func testWorkerRoundTrip() async throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1",
      "Requires local in-memory Worker on port 8788.")
    let api = try API(demo: true)
    let text = "# macOS test \(UUID())\n\n日本語"
    let created = try await api.save(text, base: nil)
    let listResponse = try await api.list()
    let list = try XCTUnwrap(listResponse)
    XCTAssertTrue(list.items.contains(where: { $0.id == created.id }))
    if let etag = list.etag {
      let unchanged = try await api.list(etag: etag)
      XCTAssertNil(unchanged)
    }
    let read = try await api.get(created.id)
    XCTAssertEqual(read.markdown, text)
    let edited = try await api.save(text + "\n追記", base: read)
    XCTAssertNotEqual(edited.sha, read.sha)
    do {
      _ = try await api.save("stale", base: read)
      XCTFail("Expected rejection")
    } catch {
      let saved = try await api.get(created.id)
      XCTAssertEqual(saved.markdown, edited.markdown)
    }
    do {
      _ = try await api.save(text + " stale", base: read)
      XCTFail("Expected conflict")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("競合"))
    }
  }

  func testWorkerPinRoundTrip() async throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1",
      "Requires local in-memory Worker on port 8788.")
    let api = try API(demo: true)
    let first = try await api.save("# Alpha pin \(UUID())", base: nil)
    let second = try await api.save("# Zeta pin \(UUID())", base: nil)
    let pinned = try await api.pin(second.id, pinned: true)
    XCTAssertTrue(pinned)
    let listResponse = try await api.list()
    let listed = try XCTUnwrap(listResponse)
    let zetaIndex = try XCTUnwrap(listed.items.firstIndex(where: { $0.id == second.id }))
    let alphaIndex = try XCTUnwrap(listed.items.firstIndex(where: { $0.id == first.id }))
    XCTAssertLessThan(zetaIndex, alphaIndex)
    XCTAssertTrue(listed.items[zetaIndex].pinned)
    XCTAssertFalse(listed.items[alphaIndex].pinned)
    let fetched = try await api.get(second.id)
    XCTAssertTrue(fetched.pinned)
    let unpinned = try await api.pin(second.id, pinned: false)
    XCTAssertFalse(unpinned)
  }
}
