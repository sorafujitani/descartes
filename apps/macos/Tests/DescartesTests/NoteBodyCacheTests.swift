import XCTest

@testable import Descartes

final class NoteBodyCacheTests: XCTestCase {
  private func directory() -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  private func document(_ id: UUID = UUID(), _ body: String, _ number: Int = 1) -> Document {
    let firstLine = body.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    let title =
      firstLine.hasPrefix("# ")
      ? String(firstLine.dropFirst(2)).trimmingCharacters(in: .whitespaces)
      : ""
    return Document(
      id: id, title: title, markdown: body,
      sha: String(repeating: String(number % 10), count: 40))
  }

  func testCacheIsPrivateBoundedAndSeparatedByDestination() throws {
    let folder = directory()
    let cache = NoteCache(directory: folder, maxNotes: 2, maxTotalBytes: 10_000)
    let first = document(UUID(), "# One")
    let second = document(UUID(), "# Two", 2)
    let third = document(UUID(), "# Three", 3)
    XCTAssertTrue(cache.store(first))
    XCTAssertTrue(cache.store(second))
    XCTAssertTrue(cache.store(third))
    XCTAssertNil(cache.cached(first.id))
    XCTAssertEqual(cache.cached(second.id)?.markdown, second.markdown)
    XCTAssertEqual(cache.cached(third.id)?.markdown, third.markdown)

    let demo = NoteCache.directory(for: URL(string: "http://127.0.0.1:8788")!)
    let real = NoteCache.directory(for: URL(string: "https://notes.example.com")!)
    XCTAssertNotEqual(demo, real)
    XCTAssertEqual(
      try FileManager.default.attributesOfItem(atPath: folder.path)[.posixPermissions] as? NSNumber,
      NSNumber(value: 0o700))
  }

  @MainActor func testSameBodyWithNewRemotePinIsFirstBeforeOpeningSearch() async throws {
    let root = directory()
    let id = UUID()
    let cached = document(id, "# Z\nbody", 1)
    let cache = root.appending(path: "cache")
    XCTAssertTrue(NoteCache(directory: cache).store(cached))
    var fresh = cached
    fresh.pinned = true
    let file = root.appending(path: "titles.json")
    let list = TitleList(
      etag: "\"old\"", items: [Summary(id: UUID(), title: "A"), Summary(id: id, title: "Z")])
    try JSONEncoder().encode(list).write(to: file)
    let book = Notebook(
      demo: true, lister: { _ in nil }, listFile: file, getter: { _ in fresh },
      noteCacheDirectory: cache, draftDirectory: directory())
    book.open(id)
    try await wait(for: .seconds(2)) { !book.revalidating }
    XCTAssertTrue(book.isPinned)
    book.browse()
    XCTAssertEqual(PickerSheet(book: book).rows.first?.id, id)
    let persisted = try JSONDecoder().decode(TitleList.self, from: Data(contentsOf: file))
    XCTAssertTrue(persisted.items.first?.pinned == true)
    XCTAssertNil(persisted.etag)
    try await wait(for: .seconds(2)) { !book.refreshing }
  }

  @MainActor func testSlowCachedReadCannotRevertNewLocalPin() async throws {
    let cached = document(UUID(), "# T")
    let cache = directory()
    XCTAssertTrue(NoteCache(directory: cache).store(cached))
    var resume: CheckedContinuation<Document, Never>?
    let book = Notebook(
      demo: true, pinner: { _, value in value }, listFile: directory().appending(path: "titles"),
      getter: { _ in await withCheckedContinuation { resume = $0 } },
      noteCacheDirectory: cache, draftDirectory: directory())
    book.open(cached.id)
    try await wait(for: .seconds(2)) { resume != nil }
    book.togglePin()
    XCTAssertTrue(book.isPinned)
    try await wait(for: .seconds(2)) { !book.pinning }
    resume?.resume(returning: cached)
    try await wait(for: .seconds(2)) { !book.revalidating }
    XCTAssertTrue(book.isPinned)
    XCTAssertEqual(book.base?.pinned, true)
    XCTAssertEqual(NoteCache(directory: cache).cached(cached.id)?.pinned, true)
  }

  @MainActor func testCachedOpeningKeepsLocalEditsWhenRemoteChanged() async throws {
    let cacheDirectory = directory()
    let draftDirectory = directory()
    let id = UUID()
    let cached = document(id, "# T\nold", 1)
    let newer = document(id, "# T\nremote", 2)
    XCTAssertTrue(NoteCache(directory: cacheDirectory).store(cached))
    let book = Notebook(
      demo: true,
      lister: { _ in nil },
      listFile: directory().appending(path: "titles.json"),
      getter: { _ in
        try await Task.sleep(for: .milliseconds(30))
        return newer
      },
      noteCacheDirectory: cacheDirectory,
      draftDirectory: draftDirectory)
    book.timing.idle = Duration.seconds(60)

    book.open(id)
    XCTAssertEqual(book.text, cached.markdown, "the cached body is shown before the read finishes")
    book.text = "# T\nlocal edit"
    try await wait(for: .seconds(2)) { !book.revalidating }

    XCTAssertEqual(book.text, "# T\nlocal edit")
    XCTAssertEqual(book.base?.sha, cached.sha)
    XCTAssertTrue(book.paused)
    XCTAssertEqual(NoteCache(directory: cacheDirectory).cached(id)?.sha, newer.sha)
    XCTAssertEqual(DraftStore(directory: draftDirectory).draft(for: id)?.markdown, book.text)
  }

  @MainActor func testOfflineRevalidationKeepsCachedNoteAndDeletionInvalidatesIt() async throws {
    let cacheDirectory = directory()
    let draftDirectory = directory()
    let id = UUID()
    let cached = document(id, "# T\noffline")
    XCTAssertTrue(NoteCache(directory: cacheDirectory).store(cached))
    let offline = Notebook(
      demo: true,
      listFile: directory().appending(path: "titles.json"),
      getter: { _ in throw Problem("offline") },
      noteCacheDirectory: cacheDirectory,
      draftDirectory: draftDirectory)
    offline.open(id)
    try await wait(for: .seconds(2)) { !offline.revalidating }
    XCTAssertEqual(offline.text, cached.markdown)
    XCTAssertEqual(offline.message, "offline")
    XCTAssertFalse(offline.paused)

    let deleted = Notebook(
      demo: true,
      listFile: directory().appending(path: "titles.json"),
      getter: { _ in throw Problem("gone", status: 404) },
      noteCacheDirectory: cacheDirectory,
      draftDirectory: directory())
    // Re-seed the cache because the offline instance must retain it for this independent read.
    XCTAssertTrue(NoteCache(directory: cacheDirectory).store(cached))
    deleted.open(id)
    try await wait(for: .seconds(2)) { !deleted.revalidating }
    XCTAssertNil(NoteCache(directory: cacheDirectory).cached(id))
    XCTAssertNil(deleted.base)
    XCTAssertEqual(deleted.text, "# ")
  }

  @MainActor func testCrashDraftIsListedButOnlyExplicitRestoreChangesTheEditor() throws {
    let cacheDirectory = directory()
    let draftDirectory = directory()
    let first = Notebook(
      demo: true, listFile: directory().appending(path: "titles.json"),
      noteCacheDirectory: cacheDirectory, draftDirectory: draftDirectory)
    first.timing.idle = .seconds(60)
    first.text = "# Recovered\nlocal"
    first.persistCurrentDraft()
    let draft = try XCTUnwrap(DraftStore(directory: draftDirectory).draft(for: nil))
    XCTAssertEqual(draft.id, nil)

    let reopened = Notebook(
      demo: true, listFile: directory().appending(path: "titles.json"),
      noteCacheDirectory: cacheDirectory, draftDirectory: draftDirectory)
    XCTAssertEqual(reopened.text, "# ", "recovery is not automatic")
    XCTAssertTrue(reopened.restoreDraft(draft))
    XCTAssertEqual(reopened.text, draft.markdown)
    XCTAssertTrue(reopened.dirty)
    XCTAssertTrue(reopened.paused, "recovery alone never writes to a remote notebook")
  }

  private func wait(
    for timeout: Duration, _ condition: @escaping () -> Bool,
    file: StaticString = #filePath, line: UInt = #line
  ) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
      guard ContinuousClock.now < deadline else {
        return XCTFail("Timed out", file: file, line: line)
      }
      try await Task.sleep(for: .milliseconds(5))
    }
  }
}
