import CryptoKit
import Foundation

/// Note images are uploaded under fresh random names and never rewritten, so a name always means
/// the same bytes. Once fetched, an image is served from memory, then from a private on-disk
/// cache, so opening a note again does not download its images again. The disk limit covers the
/// whole cache root, every origin's directory included.
actor ImageCache {
  typealias Fetch = @Sendable (String) async throws -> Data
  /// The API serves images up to 4 MiB; nothing larger is stored or read back.
  static let imageLimit = 4 * 1024 * 1024

  nonisolated let files: AssetFiles
  private let diskLimit: Int
  private let memory = NSCache<NSString, NSData>()
  private let fetch: Fetch
  /// One download per name: later requests for the same image wait for it.
  private var pending: [String: Task<(data: Data, stored: Bool), Error>] = [:]
  /// Bytes on disk as last measured plus those written since; `nil` until measured.
  private var usage: Int?
  private var pruning: Task<Void, Never>?
  private var writtenWhilePruning = 0

  init(
    directory: URL, memoryLimit: Int = 64 * 1024 * 1024, diskLimit: Int = 256 * 1024 * 1024,
    fetch: @escaping Fetch
  ) {
    files = AssetFiles(directory: directory)
    self.diskLimit = diskLimit
    memory.totalCostLimit = memoryLimit
    self.fetch = fetch
  }

  /// The cache for one API origin. Each download reads the Access credentials again (a small
  /// file, next to a network request), so a renewed token or corrected secret applies to the next
  /// uncached image without a restart. If the settings now name another origin, the download
  /// throws `OriginChanged` instead of storing that origin's image here.
  static func make(origin: URL, demo: Bool) -> ImageCache {
    ImageCache(directory: directory(for: origin)) { name in
      let api = try API(demo: demo)
      guard api.origin == origin else { throw OriginChanged(origin: api.origin) }
      return try await api.imageData(name)
    }
  }
  struct OriginChanged: Error {
    let origin: URL
  }
  /// One directory per API origin, so the demo server's images never mix with real ones.
  static func directory(for origin: URL) -> URL {
    let key = "\(origin.scheme ?? "")://\(origin.host ?? "")" + (origin.port.map { ":\($0)" } ?? "")
    let digest = SHA256.hash(data: Data(key.utf8)).prefix(8).map { String(format: "%02x", $0) }
    return FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appending(path: Bundle.main.bundleIdentifier ?? "Descartes")
      .appending(path: "assets")
      .appending(path: digest.joined())
  }

  func image(_ name: String) async throws -> Data {
    guard API.isAssetName(name) else { throw Problem("画像の参照先が正しくありません。") }
    let key = name as NSString
    if let hit = memory.object(forKey: key) { return hit as Data }
    if let running = pending[name] { return try await running.value.data }
    // File and network work stays off this actor so other images are not held up.
    let task = Task.detached { [files, fetch] () throws -> (data: Data, stored: Bool) in
      if let stored = files.read(name) { return (stored, false) }
      let data = try await fetch(name)
      guard data.count <= Self.imageLimit else { throw Problem("画像を読み込めませんでした。") }
      return (data, files.write(name, data))
    }
    pending[name] = task
    let result = await task.result
    pending[name] = nil
    let loaded = try result.get()
    memory.setObject(loaded.data as NSData, forKey: key, cost: loaded.data.count)
    if loaded.stored { recordWrite(loaded.data.count) }
    return loaded.data
  }
  /// Waits for a running prune (for tests).
  func settle() async { await pruning?.value }

  /// The first write of a session measures the cache root; later writes only add up, and the
  /// root is scanned again only when the total passes the limit.
  private func recordWrite(_ bytes: Int) {
    if pruning != nil {
      writtenWhilePruning += bytes
      return
    }
    usage = usage.map { $0 + bytes }
    if let usage, usage <= diskLimit { return }
    let files = files
    let limit = diskLimit
    writtenWhilePruning = 0
    pruning = Task.detached(priority: .utility) { [weak self] in
      // Pruning to below the limit leaves room, so the next writes do not prune again at once.
      let remaining = files.prune(limit: limit, target: limit / 4 * 3)
      await self?.finishPruning(remaining)
    }
  }
  private func finishPruning(_ remaining: Int) {
    usage = remaining + writtenWhilePruning
    writtenWhilePruning = 0
    pruning = nil
  }
}

/// The cache directory: one file per asset name, readable only by the user.
struct AssetFiles: Sendable {
  let directory: URL
  /// Holds the directories of all origins (assets/), so pruning also reaches the demo server's
  /// images and those of an origin no longer in use.
  var root: URL { directory.deletingLastPathComponent() }

  /// The file for an asset name; anything else (paths, other names) has none.
  func file(for name: String) -> URL? {
    guard API.isAssetName(name) else { return nil }
    let url = directory.appending(path: name, directoryHint: .notDirectory)
    guard url.deletingLastPathComponent().standardizedFileURL.path
      == directory.standardizedFileURL.path
    else { return nil }
    return url
  }
  /// A stored image, or `nil` if there is none (or it is not a plain file within the size limit).
  func read(_ name: String) -> Data? {
    let manager = FileManager.default
    guard let url = file(for: name),
      // Unlike reading, attributesOfItem does not follow a symbolic link.
      let attributes = try? manager.attributesOfItem(atPath: url.path),
      attributes[.type] as? FileAttributeType == .typeRegular,
      let size = (attributes[.size] as? NSNumber)?.intValue,
      (1...ImageCache.imageLimit).contains(size),
      let data = try? Data(contentsOf: url), (1...ImageCache.imageLimit).contains(data.count)
    else { return nil }
    // Pruning removes the least recently used images first.
    try? manager.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    return data
  }
  /// Stores an image atomically (a complete file or none) with user-only permissions.
  @discardableResult func write(_ name: String, _ data: Data) -> Bool {
    guard let url = file(for: name), (1...ImageCache.imageLimit).contains(data.count) else {
      return false
    }
    let manager = FileManager.default
    let privateDirectory: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
    do {
      try manager.createDirectory(
        at: directory, withIntermediateDirectories: true, attributes: privateDirectory)
      try manager.setAttributes(privateDirectory, ofItemAtPath: directory.path)
    } catch { return false }
    let temporary = directory.appending(path: ".\(UUID().uuidString).tmp").path
    let descriptor = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { return false }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false)
    // The data must reach the drive before the rename does, or power loss could leave a complete
    // name over partial bytes. F_BARRIERFSYNC is fsync plus a drive barrier (plain fsync on macOS
    // lets the drive reorder writes); fsync alone is the fallback where it is not supported.
    let written =
      (try? handle.write(contentsOf: data)) != nil
      && (fcntl(descriptor, F_BARRIERFSYNC) == 0 || fsync(descriptor) == 0)
    guard close(descriptor) == 0, written, rename(temporary, url.path) == 0 else {
      unlink(temporary)
      return false
    }
    return true
  }
  /// Once the images in the root's directories (every origin's) take more than `limit` bytes,
  /// deletes the least recently used ones until at most `target` remain. Returns the bytes left.
  /// Only asset files are counted or deleted; anything else in the root is left alone.
  func prune(limit: Int, target: Int) -> Int {
    let manager = FileManager.default
    let folderKeys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey]
    let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
    let folders =
      (try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(folderKeys)))
      ?? []
    let entries = folders.flatMap { folder -> [(url: URL, size: Int, used: Date)] in
      guard let kind = try? folder.resourceValues(forKeys: folderKeys), kind.isDirectory == true,
        kind.isSymbolicLink != true,
        let urls = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys)
      else { return [] }
      return urls.compactMap { url in
        guard API.isAssetName(url.lastPathComponent),
          let values = try? url.resourceValues(forKeys: Set(keys)), values.isRegularFile == true
        else { return nil }
        return (url, values.fileSize ?? 0, values.contentModificationDate ?? .distantPast)
      }
    }
    var total = entries.reduce(0) { $0 + $1.size }
    guard total > limit else { return total }
    for entry in entries.sorted(by: { $0.used < $1.used }) where total > target {
      if (try? manager.removeItem(at: entry.url)) != nil { total -= entry.size }
    }
    return total
  }
}
