import CryptoKit
import Foundation

/// A locally saved, not-yet-acknowledged edit. It is never applied automatically.
struct NotebookDraft: Codable, Equatable {
  let token: UUID
  let id: UUID?
  let base: Document?
  let markdown: String
  let folder: String?
  let updatedAt: Date

  static func == (lhs: NotebookDraft, rhs: NotebookDraft) -> Bool {
    guard lhs.token == rhs.token, lhs.id == rhs.id, lhs.markdown == rhs.markdown,
      lhs.folder == rhs.folder, lhs.updatedAt == rhs.updatedAt
    else {
      return false
    }
    switch (lhs.base, rhs.base) {
    case (nil, nil): return true
    case (let left?, let right?):
      return left.id == right.id && left.title == right.title && left.markdown == right.markdown
        && left.sha == right.sha && left.pinned == right.pinned
    default: return false
    }
  }

  init(
    token: UUID = UUID(), id: UUID?, base: Document?, markdown: String, folder: String? = nil,
    updatedAt: Date = Date()
  ) {
    self.token = token
    self.id = id
    self.base = base
    self.markdown = markdown
    self.folder = folder
    self.updatedAt = updatedAt
  }

  var key: String { token.uuidString.lowercased() }
}

/// Crash/offline recovery storage. Files are private, one draft per editing session, and bounded by size.
final class DraftStore {
  static let maxDrafts = 20
  static let maxTotalBytes = 8 * 1024 * 1024
  static let maxDraftBytes = 3 * 1024 * 1024

  let directory: URL
  private let maxDrafts: Int
  private let maxTotalBytes: Int
  private let maxDraftBytes: Int

  init(
    directory: URL, maxDrafts: Int = DraftStore.maxDrafts,
    maxTotalBytes: Int = DraftStore.maxTotalBytes,
    maxDraftBytes: Int = DraftStore.maxDraftBytes
  ) {
    self.directory = directory
    self.maxDrafts = max(1, maxDrafts)
    self.maxTotalBytes = max(1, maxTotalBytes)
    self.maxDraftBytes = max(1, maxDraftBytes)
  }

  static func directory(for origin: URL) -> URL {
    let key = NoteCache.destinationKey(origin)
    let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appending(path: Bundle.main.bundleIdentifier ?? "Descartes")
      .appending(path: "drafts")
      .appending(path: digest)
  }

  func all() -> [NotebookDraft] {
    let manager = FileManager.default
    guard
      let files = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    else { return [] }
    return files.compactMap(read).sorted { $0.updatedAt > $1.updatedAt }
  }

  func draft(for id: UUID?) -> NotebookDraft? {
    all().first { $0.id == id }
  }

  @discardableResult func save(_ draft: NotebookDraft) -> Bool {
    guard draft.id == draft.base?.id,
      draft.markdown.utf8.count <= maxDraftBytes,
      let data = try? JSONEncoder().encode(draft), data.count <= maxDraftBytes
    else {
      return false
    }

    let others = all().filter { $0.key != draft.key }
    var kept = [draft]
    var total = data.count
    for other in others {
      guard kept.count < maxDrafts,
        let otherData = try? JSONEncoder().encode(other),
        total + otherData.count <= maxTotalBytes
      else { break }
      kept.append(other)
      total += otherData.count
    }

    guard total <= maxTotalBytes, writePrivate(data, to: file(for: draft.key)) else { return false }
    prune(keeping: Set(kept.map(\.key)))
    return true
  }

  func remove(token: UUID) {
    try? FileManager.default.removeItem(at: file(for: token.uuidString.lowercased()))
  }

  func remove(_ draft: NotebookDraft) { remove(token: draft.token) }

  private func file(for key: String) -> URL {
    directory.appending(path: key + ".json", directoryHint: .notDirectory)
  }

  private func read(_ url: URL) -> NotebookDraft? {
    let manager = FileManager.default
    guard url.pathExtension == "json",
      let key = UUID(uuidString: url.deletingPathExtension().lastPathComponent)?.uuidString
        .lowercased(),
      let attributes = try? manager.attributesOfItem(atPath: url.path),
      attributes[.type] as? FileAttributeType == .typeRegular,
      let size = (attributes[.size] as? NSNumber)?.intValue,
      size > 0, size <= maxDraftBytes,
      let data = try? Data(contentsOf: url),
      let draft = try? JSONDecoder().decode(NotebookDraft.self, from: data),
      draft.key == key,
      draft.id == draft.base?.id,
      draft.markdown.utf8.count <= maxDraftBytes
    else { return nil }
    return draft
  }

  private func prune(keeping keys: Set<String>) {
    guard
      let files = try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: nil)
    else { return }
    for url in files where url.pathExtension == "json" {
      let key = url.deletingPathExtension().lastPathComponent
      if !keys.contains(key) { try? FileManager.default.removeItem(at: url) }
    }
  }

}
