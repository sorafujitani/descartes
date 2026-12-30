import XCTest

@testable import Descartes

@MainActor final class FolderTests: XCTestCase {
  func testWorkerFolderSelectionAndSearch() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["DESCARTES_TEST_DEMO"] == "1")
    let api = try API(demo: true)
    let name = "ブログ \(UUID())"
    let book = Notebook(demo: true)
    book.folders.change(FolderChange(type: "create", name: name), for: book)
    while book.folders.saving { try await Task.sleep(for: .milliseconds(10)) }
    let folder = try XCTUnwrap(book.folders.state.folders.first { $0.name == name })
    XCTAssertEqual(book.folderScope, folder.id)
    book.new()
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
    let updated = try await api.folders(
      FolderChange(
        type: "move", id: doc.id.uuidString.lowercased(), previous: folder.id, folder: "root"))
    XCTAssertEqual(updated.location(doc.id), "root")
    _ = try await api.folders(FolderChange(type: "delete", id: folder.id, previous: name))
    let same = try await api.get(doc.id)
    XCTAssertEqual(same.sha, doc.sha)
    try await api.remove(doc)
  }
}
