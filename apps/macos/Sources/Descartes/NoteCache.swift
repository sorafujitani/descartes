import CryptoKit
import Foundation

/// A private, per-destination cache of the last server-acknowledged note bodies.
/// The cache is only a fast starting point: every cached note is revalidated before its SHA is
/// trusted for a normal save.
final class NoteCache {
  static let maxNotes = 20
  static let maxTotalBytes = 1024 * 1024
  static let maxNoteBytes = 128 * 1024

  private struct Entry: Codable, Equatable {
    let id: UUID
    let size: Int
  }

  let directory: URL
  private let maxNotes: Int
  private let maxTotalBytes: Int
  private let maxNoteBytes: Int
  private var memory: [UUID: Document] = [:]

  init(
    directory: URL, maxNotes: Int = NoteCache.maxNotes,
    maxTotalBytes: Int = NoteCache.maxTotalBytes,
    maxNoteBytes: Int = NoteCache.maxNoteBytes
  ) {
    self.directory = directory
    self.maxNotes = max(1, maxNotes)
    self.maxTotalBytes = max(1, maxTotalBytes)
    self.maxNoteBytes = max(1, maxNoteBytes)
  }

  /// A stable directory name that does not disclose the authenticated destination.
  static func directory(for origin: URL) -> URL {
    let key = destinationKey(origin)
    let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appending(path: Bundle.main.bundleIdentifier ?? "Descartes")
      .appending(path: "note-cache")
      .appending(path: digest)
  }

  static func destinationKey(_ origin: URL) -> String {
    let scheme = origin.scheme?.lowercased() ?? ""
    let host = origin.host?.lowercased() ?? ""
    let port = origin.port.map { ":\($0)" } ?? ""
    return "\(scheme)://\(host)\(port)"
  }

  /// Returns a cached document and moves it to the most-recently-used position.
  func cached(_ id: UUID) -> Document? {
    guard let entry = readIndex().first(where: { $0.id == id }) else {
      memory.removeValue(forKey: id)
      return nil
    }
    if let hit = memory[id] {
      touch(id)
      return hit
    }
    guard let data = readFile(file(for: id)), data.count == entry.size,
      let document = try? JSONDecoder().decode(Document.self, from: data),
      document.id == id, valid(document)
    else {
      remove(id)
      return nil
    }
    memory[id] = document
    touch(id)
    return document
  }

  /// Stores only a complete, acknowledged document. An oversized note evicts its old copy.
  @discardableResult func store(_ document: Document) -> Bool {
    guard valid(document), let data = try? JSONEncoder().encode(document),
      data.count <= maxNoteBytes
    else {
      remove(document.id)
      return false
    }

    let others = readIndex().filter { $0.id != document.id }
    var kept = [Entry(id: document.id, size: data.count)]
    var total = data.count
    for entry in others {
      guard kept.count < maxNotes, total + entry.size <= maxTotalBytes else { break }
      kept.append(entry)
      total += entry.size
    }

    // Remove old/orphaned files before writing, so a full disk cannot leave an old SHA looking
    // current after this copy was rejected.
    let keptIDs = Set(kept.map(\.id))
    for id in memory.keys where !keptIDs.contains(id) { memory.removeValue(forKey: id) }
    prune(keeping: keptIDs)
    guard writePrivate(data, to: file(for: document.id)) else {
      remove(document.id)
      return false
    }
    guard writeIndex(kept) else {
      remove(document.id)
      return false
    }
    memory[document.id] = document
    return true
  }

  func remove(_ id: UUID) {
    memory.removeValue(forKey: id)
    try? FileManager.default.removeItem(at: file(for: id))
    let remaining = readIndex().filter { $0.id != id }
    _ = writeIndex(remaining)
  }

  func all() -> [Document] {
    readIndex().compactMap { cachedWithoutTouch($0.id) }
  }

  private func cachedWithoutTouch(_ id: UUID) -> Document? {
    guard let entry = readIndex().first(where: { $0.id == id }) else {
      memory.removeValue(forKey: id)
      return nil
    }
    if let hit = memory[id] { return hit }
    guard let data = readFile(file(for: id)), data.count == entry.size,
      let document = try? JSONDecoder().decode(Document.self, from: data),
      document.id == id, valid(document)
    else { return nil }
    memory[id] = document
    return document
  }

  private func touch(_ id: UUID) {
    var index = readIndex()
    guard let position = index.firstIndex(where: { $0.id == id }), position != 0 else { return }
    let entry = index.remove(at: position)
    index.insert(entry, at: 0)
    _ = writeIndex(index)
  }

  private func valid(_ document: Document) -> Bool {
    guard !document.sha.isEmpty,
      document.sha.count == 40,
      document.sha.allSatisfy({ $0.isHexDigit }),
      document.markdown.utf8.count <= maxNoteBytes
    else { return false }
    return true
  }

  private func readIndex() -> [Entry] {
    guard let data = readFile(directory.appending(path: "index.json")),
      let entries = try? JSONDecoder().decode([Entry].self, from: data)
    else { return [] }
    var seen = Set<UUID>()
    return entries.filter {
      $0.size > 0 && $0.size <= maxNoteBytes && seen.insert($0.id).inserted
    }
  }

  private func writeIndex(_ entries: [Entry]) -> Bool {
    guard let data = try? JSONEncoder().encode(entries) else { return false }
    return writePrivate(data, to: directory.appending(path: "index.json"))
  }

  private func file(for id: UUID) -> URL {
    directory.appending(path: id.uuidString.lowercased() + ".json", directoryHint: .notDirectory)
  }

  private func prune(keeping ids: Set<UUID>) {
    let manager = FileManager.default
    guard
      let files = try? manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    else { return }
    for url in files where url.pathExtension == "json" && url.lastPathComponent != "index.json" {
      guard let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent) else {
        continue
      }
      if !ids.contains(id) { try? manager.removeItem(at: url) }
    }
  }

  private func readFile(_ url: URL) -> Data? {
    let manager = FileManager.default
    guard let attributes = try? manager.attributesOfItem(atPath: url.path),
      attributes[.type] as? FileAttributeType == .typeRegular,
      let size = (attributes[.size] as? NSNumber)?.intValue,
      size > 0, size <= max(maxNoteBytes, maxTotalBytes),
      let data = try? Data(contentsOf: url)
    else { return nil }
    return data
  }

}

/// Publish an owner-only file atomically, shared by the note cache and recovery store.
@discardableResult func writePrivate(_ data: Data, to url: URL) -> Bool {
  let directory = url.deletingLastPathComponent()
  let manager = FileManager.default
  let privateDirectory: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
  let privateFile: [FileAttributeKey: Any] = [.posixPermissions: 0o600]
  let temporary = directory.appending(path: ".\(UUID().uuidString).tmp")
  do {
    try manager.createDirectory(
      at: directory, withIntermediateDirectories: true, attributes: privateDirectory)
    try manager.setAttributes(privateDirectory, ofItemAtPath: directory.path)
    try data.write(to: temporary, options: .atomic)
    try manager.setAttributes(privateFile, ofItemAtPath: temporary.path)
    if manager.fileExists(atPath: url.path) {
      _ = try manager.replaceItemAt(url, withItemAt: temporary)
    } else {
      try manager.moveItem(at: temporary, to: url)
    }
    try manager.setAttributes(privateFile, ofItemAtPath: url.path)
    return true
  } catch {
    try? manager.removeItem(at: temporary)
    return false
  }
}
