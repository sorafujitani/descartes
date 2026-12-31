import XCTest

@testable import Descartes

@MainActor final class FolderTests: XCTestCase {
  func testMemoIsVisibleInLegacyNotebooksAndClearsStaleScopeWhenDeleted() throws {
    let legacy = Data(#"{"folders":[],"assignments":{}}"#.utf8)
    var state = try JSONDecoder().decode(FolderState.self, from: legacy)
    XCTAssertEqual(state.visibleFolders, [.memo])
    let book = Notebook(demo: true)
    book.folderScope = "root"
    state.memoHidden = true
    book.reconcileFolders(state)
    XCTAssertEqual(book.folderScope, "")
    XCTAssertTrue(state.visibleFolders.isEmpty)
    XCTAssertEqual(state.destinations, [Folder(id: "root", name: "フォルダなし")])
  }

  func testWorkerFolderSelectionAndSearch() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1")
    let api = try API(demo: true)
    let name = "ブログ \(UUID())"
    let book = Notebook(demo: true)
    book.folders.change(FolderChange(type: "create", name: name), for: book)
    while book.folders.saving { try await Task.sleep(for: .milliseconds(10)) }
    let folder = try XCTUnwrap(book.folders.state.folders.first { $0.name == name })
    XCTAssertEqual(book.folderScope, folder.id)
    let picker = PickerSheet(book: book)
    picker.stepFolder(1)
    XCTAssertEqual(book.folderScope, "")
    picker.stepFolder(-1)
    XCTAssertEqual(book.folderScope, folder.id)
    book.new()
    book.moveNote(to: "root")
    XCTAssertNil(book.newFolder)
    XCTAssertEqual(book.folderScope, folder.id)
    book.moveNote(to: folder.id)
    book.folderScope = "root"
    let marker = UUID().uuidString
    book.text = "# 原稿\n\n\(marker)"
    await book.flush()
    let doc = try XCTUnwrap(book.base)
    let state = try await api.folders()
    XCTAssertEqual(state.location(doc.id), folder.id)
    let hits = try await api.search(marker, scope: folder.id)
    XCTAssertEqual(hits.map(\.id), [doc.id])
    let excluded = try await api.search(marker, scope: "root")
    XCTAssertTrue(excluded.isEmpty)
    book.folderScope = folder.id
    book.choosingFolder = true
    book.moveNote(to: "root")
    while book.folders.saving { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertFalse(book.choosingFolder)
    XCTAssertEqual(book.folderScope, folder.id)
    XCTAssertEqual(book.noteFolder, "root")
    let updated = try await api.folders()
    XCTAssertEqual(updated.location(doc.id), "root")
    book.folderScope = "root"
    book.folders.change(FolderChange(type: "delete", id: "root", previous: "メモ"), for: book)
    while book.folders.saving { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertEqual(book.folderScope, "")
    await book.folders.refresh()
    XCTAssertFalse(book.folders.filters.contains(.memo))
    picker.stepFolder(1)
    XCTAssertNotEqual(book.folderScope, "root")
    book.folders.change(FolderChange(type: "create", name: "メモ"), for: book)
    while book.folders.saving { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertEqual(book.folderScope, "root")
    XCTAssertEqual(book.folders.state.folders, state.folders)
    _ = try await api.folders(FolderChange(type: "delete", id: folder.id, previous: name))
    let same = try await api.get(doc.id)
    XCTAssertEqual(same.sha, doc.sha)
    try await api.remove(doc)
  }
}
