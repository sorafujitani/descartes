import XCTest

@testable import Descartes

/// Counts downloads; each one can be delayed, rejected or answered with other bytes.
private actor FakeNetwork {
  private(set) var requests: [String] = []
  var failures = 0
  var delay: Duration = .zero
  var body = Data(repeating: 7, count: 1000)
  func configure(failures: Int = 0, delay: Duration = .zero, body: Data? = nil) {
    self.failures = failures
    self.delay = delay
    if let body { self.body = body }
  }
  func fetch(_ name: String) async throws -> Data {
    requests.append(name)
    if delay > .zero { try await Task.sleep(for: delay) }
    if failures > 0 {
      failures -= 1
      throw Problem("offline")
    }
    return body + Data(name.utf8)
  }
}

final class ImageCacheTests: XCTestCase {
  private let asset = "11111111-1111-1111-1111-111111111111.png"

  /// One origin's directory inside a fresh cache root (assets/).
  private func temporaryDirectory() -> URL {
    let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    addTeardownBlock { try? FileManager.default.removeItem(at: root) }
    return root.appending(path: "assets/origin")
  }
  private func cache(
    _ directory: URL, _ network: FakeNetwork, diskLimit: Int = 1024 * 1024
  ) -> ImageCache {
    ImageCache(directory: directory, diskLimit: diskLimit) { try await network.fetch($0) }
  }
  /// Bytes of the images in every origin's directory under the cache root.
  private func imageBytes(_ root: URL) throws -> Int {
    let manager = FileManager.default
    let files = try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
      .flatMap { try manager.contentsOfDirectory(at: $0, includingPropertiesForKeys: [.fileSizeKey]) }
      .filter { API.isAssetName($0.lastPathComponent) }
    return try files.reduce(0) { $0 + (try $1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
  }

  func testRepeatedRequestsAreServedFromMemoryThenDisk() async throws {
    let directory = temporaryDirectory()
    let network = FakeNetwork()
    let first = cache(directory, network)
    let downloaded = try await first.image(asset)
    let again = try await first.image(asset)
    XCTAssertEqual(again, downloaded)
    var requests = await network.requests
    XCTAssertEqual(requests, [asset], "the second request is answered from memory")

    // A new cache (the next launch) reads the image from disk instead of the network.
    let reopened = cache(directory, network)
    let stored = try await reopened.image(asset)
    XCTAssertEqual(stored, downloaded)
    requests = await network.requests
    XCTAssertEqual(requests, [asset])

    // Notes are private: the cache is readable only by the user.
    let manager = FileManager.default
    let folder = try manager.attributesOfItem(atPath: directory.path)
    let file = try manager.attributesOfItem(atPath: directory.appending(path: asset).path)
    XCTAssertEqual((folder[.posixPermissions] as? NSNumber)?.intValue, 0o700)
    XCTAssertEqual((file[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    XCTAssertEqual(try manager.contentsOfDirectory(atPath: directory.path), [asset])
  }

  func testConcurrentRequestsShareOneDownload() async throws {
    let network = FakeNetwork()
    await network.configure(delay: .milliseconds(200))
    let images = cache(temporaryDirectory(), network)
    let asset = asset
    let results = try await withThrowingTaskGroup(of: Data.self) { group in
      for _ in 0..<5 { group.addTask { try await images.image(asset) } }
      return try await group.reduce(into: []) { $0.append($1) }
    }
    XCTAssertEqual(results.count, 5)
    XCTAssertEqual(Set(results).count, 1)
    let requests = await network.requests
    XCTAssertEqual(requests, [asset])
  }

  func testInvalidNamesNeverReachTheDiskOrNetwork() async throws {
    let directory = temporaryDirectory()
    let network = FakeNetwork()
    let images = cache(directory, network)
    for invalid in [
      "", "../escape.png", "/etc/passwd", "\(asset)/../../escape.png", "\(asset)\n",
      "11111111-1111-1111-1111-111111111111.PNG", "11111111-1111-1111-1111-111111111111.gif",
      "../11111111-1111-1111-1111-111111111111.png",
    ] {
      do {
        _ = try await images.image(invalid)
        XCTFail("accepted \(String(reflecting: invalid))")
      } catch {}
      XCTAssertNil(images.files.file(for: invalid))
      XCTAssertNil(images.files.read(invalid))
      XCTAssertFalse(images.files.write(invalid, Data([1])))
    }
    let requests = await network.requests
    XCTAssertEqual(requests, [])
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
  }

  func testFailuresAndOversizedImagesAreNotCached() async throws {
    let directory = temporaryDirectory()
    let network = FakeNetwork()
    await network.configure(failures: 1)
    let images = cache(directory, network)
    do {
      _ = try await images.image(asset)
      XCTFail("the failed download succeeded")
    } catch {}
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appending(path: asset).path))
    _ = try await images.image(asset)
    var requests = await network.requests
    XCTAssertEqual(requests, [asset, asset], "a failure is retried, not remembered")

    let large = "22222222-2222-2222-2222-222222222222.webp"
    await network.configure(body: Data(count: ImageCache.imageLimit))
    do {
      _ = try await images.image(large)
      XCTFail("an image over 4 MiB was accepted")
    } catch {}
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appending(path: large).path))

    // A stored file over the limit is ignored and downloaded again.
    let planted = "33333333-3333-3333-3333-333333333333.jpg"
    try Data(count: ImageCache.imageLimit + 1).write(to: directory.appending(path: planted))
    XCTAssertNil(images.files.read(planted))
    await network.configure(body: Data(repeating: 1, count: 10))
    let fresh = try await images.image(planted)
    XCTAssertEqual(fresh.count, 10 + planted.utf8.count)
    requests = await network.requests
    XCTAssertEqual(requests.last, planted)
  }

  func testPruningKeepsTheDiskWithinItsLimit() async throws {
    let directory = temporaryDirectory()
    let network = FakeNetwork()
    await network.configure(body: Data(repeating: 1, count: 3000))
    let limit = 10_000
    let images = cache(directory, network, diskLimit: limit)
    let names = (1...6).map { "0000000\($0)-0000-0000-0000-000000000000.png" }
    for name in names {
      _ = try await images.image(name)
      await images.settle()
      XCTAssertLessThanOrEqual(try imageBytes(directory.deletingLastPathComponent()), limit)
    }
    let kept = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    XCTAssertTrue(kept.contains(names.last!), "the newest image is kept")
    XCTAssertFalse(kept.contains(names.first!), "the oldest image is removed")
  }

  func testPruningBoundsEveryOriginTogether() async throws {
    let directory = temporaryDirectory()
    let root = directory.deletingLastPathComponent()
    let manager = FileManager.default
    // Another origin (the demo server, or one no longer configured) left older images behind.
    let other = AssetFiles(directory: root.appending(path: "other"))
    let old = (1...3).map { "aaaaaaa\($0)-0000-0000-0000-000000000000.png" }
    for (age, name) in old.enumerated() {
      XCTAssertTrue(other.write(name, Data(repeating: 2, count: 3000)))
      try manager.setAttributes(
        [.modificationDate: Date(timeIntervalSince1970: Double(age))],
        ofItemAtPath: other.directory.appending(path: name).path)
    }
    // Not an image, so neither counted nor deleted.
    let unrelated = other.directory.appending(path: "notes.txt")
    try Data(count: 50_000).write(to: unrelated)

    let network = FakeNetwork()
    await network.configure(body: Data(repeating: 1, count: 3000))
    let limit = 10_000
    let images = cache(directory, network, diskLimit: limit)
    let names = (1...2).map { "0000000\($0)-0000-0000-0000-000000000000.png" }
    for name in names {
      _ = try await images.image(name)
      await images.settle()
    }
    // This origin's own images (about 6 KB) are within the limit; the total is not until the
    // other origin's oldest images go.
    XCTAssertLessThanOrEqual(try imageBytes(root), limit)
    XCTAssertEqual(Set(try manager.contentsOfDirectory(atPath: directory.path)), Set(names))
    XCTAssertEqual(
      Set(try manager.contentsOfDirectory(atPath: other.directory.path)), [old[2], "notes.txt"])
  }

  func testDownloadsReadTheSettingsAgain() async throws {
    // The demo settings name http://127.0.0.1:8788, not the origin this cache was made for, so
    // the download stops before the network instead of storing another origin's image here.
    let images = ImageCache.make(origin: URL(string: "https://notes.example.com")!, demo: true)
    do {
      _ = try await images.image(asset)
      XCTFail("downloaded with settings for another origin")
    } catch let changed as ImageCache.OriginChanged {
      XCTAssertEqual(changed.origin, URL(string: "http://127.0.0.1:8788")!)
    }
  }

  func testEachOriginHasItsOwnPrivateDirectory() {
    let demo = ImageCache.directory(for: URL(string: "http://127.0.0.1:8788")!)
    let real = ImageCache.directory(for: URL(string: "https://notes.example.com/")!)
    XCTAssertNotEqual(demo, real)
    XCTAssertEqual(real, ImageCache.directory(for: URL(string: "https://notes.example.com")!))
    XCTAssertEqual(demo.deletingLastPathComponent(), real.deletingLastPathComponent())
    XCTAssertEqual(real.deletingLastPathComponent().lastPathComponent, "assets")
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    XCTAssertTrue(real.path.hasPrefix(caches.path + "/"))
  }
}
