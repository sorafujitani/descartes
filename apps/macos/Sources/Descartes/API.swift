import Foundation

struct Summary: Codable, Equatable, Identifiable {
  let id: UUID
  let title: String
  var pinned: Bool = false

  init(id: UUID, title: String, pinned: Bool = false) {
    self.id = id
    self.title = title
    self.pinned = pinned
  }
  enum CodingKeys: String, CodingKey { case id, title, pinned }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(UUID.self, forKey: .id)
    title = try container.decode(String.self, forKey: .title)
    pinned = try container.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
  }
  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(id, forKey: .id)
    try container.encode(title, forKey: .title)
    if pinned { try container.encode(true, forKey: .pinned) }
  }
  /// Pinned notes always appear ahead of unpinned notes, then alphabetically by title.
  static func sorted(_ items: [Summary]) -> [Summary] {
    items.sorted { lhs, rhs in
      if lhs.pinned != rhs.pinned { return lhs.pinned }
      return lhs.title.localizedStandardCompare(rhs.title) == .orderedAscending
    }
  }
}
/// A complete title list and the validator the API sent with it (none for a multi-page list).
struct TitleList: Codable, Equatable {
  var etag: String?
  var items: [Summary]
}
struct Document: Codable {
  let id: UUID
  let title, markdown, sha: String
  var pinned: Bool = false

  init(id: UUID, title: String, markdown: String, sha: String, pinned: Bool = false) {
    self.id = id
    self.title = title
    self.markdown = markdown
    self.sha = sha
    self.pinned = pinned
  }
  enum CodingKeys: String, CodingKey { case id, title, markdown, sha, pinned }
  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(UUID.self, forKey: .id)
    title = try container.decode(String.self, forKey: .title)
    markdown = try container.decode(String.self, forKey: .markdown)
    sha = try container.decode(String.self, forKey: .sha)
    pinned = try container.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
  }
  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(id, forKey: .id)
    try container.encode(title, forKey: .title)
    try container.encode(markdown, forKey: .markdown)
    try container.encode(sha, forKey: .sha)
    if pinned { try container.encode(true, forKey: .pinned) }
  }
}
struct Problem: LocalizedError {
  let message: String
  /// HTTP status of a rejected request, when there was one (409 means a SHA conflict).
  let status: Int?
  init(_ message: String, status: Int? = nil) {
    self.message = message
    self.status = status
  }
  var errorDescription: String? { message }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

struct API {
  let origin: URL
  private let headers: [String: String]
  private let session: URLSession
  private static let shared: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCache = nil
    config.timeoutIntervalForRequest = 20
    return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  }()
  private struct Credentials: Decodable {
    let origin, clientID, clientSecret: String
    enum CodingKeys: String, CodingKey {
      case origin
      case clientID = "client_id"
      case clientSecret = "client_secret"
    }
  }
  init(demo: Bool) throws {
    if demo {
      self.init(origin: URL(string: "http://127.0.0.1:8788")!)
      return
    }
    let file = FileManager.default.homeDirectoryForCurrentUser.appending(
      path: ".config/descartes/desktop-access.json")
    guard let data = try? Data(contentsOf: file),
      let credentials = try? JSONDecoder().decode(Credentials.self, from: data),
      let components = URLComponents(string: credentials.origin), components.scheme == "https",
      components.host != nil,
      components.user == nil, components.password == nil, components.query == nil,
      components.fragment == nil,
      ["", "/"].contains(components.path), let url = components.url, !credentials.clientID.isEmpty,
      !credentials.clientSecret.isEmpty
    else { throw Problem("接続設定を確認してください: ~/.config/descartes/desktop-access.json") }
    self.init(
      origin: url,
      headers: [
        "CF-Access-Client-Id": credentials.clientID,
        "CF-Access-Client-Secret": credentials.clientSecret,
      ])
  }
  init(origin: URL, headers: [String: String] = [:], session: URLSession? = nil) {
    self.origin = origin
    self.headers = headers
    self.session = session ?? Self.shared
  }
  private func exchange(
    _ path: String, method: String = "GET", body: Data? = nil, cursor: Int? = nil,
    etag: String? = nil, query: [URLQueryItem] = []
  ) async throws -> (Data, HTTPURLResponse) {
    var url = origin.appending(path: "api/" + path)
    if !query.isEmpty { url.append(queryItems: query) }
    if let cursor { url.append(queryItems: [.init(name: "cursor", value: String(cursor))]) }
    var req = URLRequest(url: url)
    // Never answer from or revalidate through a local cache: a conditional request must reach
    // the API so that its 304 comes back as a 304, not as a 200 with a stored body.
    req.cachePolicy = .reloadIgnoringLocalCacheData
    req.httpMethod = method
    req.allHTTPHeaderFields = headers
    if let etag { req.setValue(etag, forHTTPHeaderField: "If-None-Match") }
    req.setValue("Descartes-macOS/1", forHTTPHeaderField: "User-Agent")
    if let body {
      req.httpBody = body
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.setValue("1", forHTTPHeaderField: "X-Descartes-Write")
    }
    let (data, response) = try await session.data(for: req)
    guard let http = response as? HTTPURLResponse else { throw Problem("Invalid response.") }
    if etag != nil && http.statusCode == 304 { return (data, http) }
    guard (200..<300).contains(http.statusCode) else {
      let reason = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
      throw Problem(reason ?? "接続できませんでした (HTTP \(http.statusCode))。", status: http.statusCode)
    }
    return (data, http)
  }
  private func request<T: Decodable>(
    _ path: String, method: String = "GET", body: Data? = nil
  ) async throws -> T {
    let (data, _) = try await exchange(path, method: method, body: body)
    return try JSONDecoder().decode(T.self, from: data)
  }
  static let assetName =
    #"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp)"#
  /// The whole name must match (`$` alone would also accept a trailing newline).
  static func isAssetName(_ name: String) -> Bool {
    name.range(of: assetName, options: .regularExpression) == name.startIndex..<name.endIndex
  }
  func imageData(_ name: String) async throws -> Data {
    guard Self.isAssetName(name) else { throw Problem("画像の参照先が正しくありません。") }
    var req = URLRequest(url: origin.appending(path: "api/assets/" + name))
    req.allHTTPHeaderFields = headers
    let (data, response) = try await session.data(for: req)
    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
      ["image/png", "image/jpeg", "image/webp"].contains(http.mimeType ?? ""),
      data.count <= ImageCache.imageLimit
    else { throw Problem("画像を読み込めませんでした。") }
    return data
  }
  /// All titles, sorted. Pass the ETag of a previously complete list: `nil` means it is unchanged.
  func list(etag: String? = nil) async throws -> TitleList? {
    struct Page: Decodable {
      let items: [Summary]
      let next: Int?
    }
    var items = [Summary]()
    var cursor = 0
    var validator: String?
    while true {
      let (data, http) = try await exchange("docs", cursor: cursor, etag: cursor == 0 ? etag : nil)
      if http.statusCode == 304 { return nil }
      let page = try JSONDecoder().decode(Page.self, from: data)
      items += page.items
      // Only a list that fits in the first page is complete enough to carry a validator.
      validator = cursor == 0 && page.next == nil ? http.value(forHTTPHeaderField: "ETag") : nil
      guard let next = page.next else { break }
      guard next > cursor else { throw Problem("Invalid cursor.") }
      cursor = next
    }
    return TitleList(etag: validator, items: Summary.sorted(items))
  }
  func get(_ id: UUID) async throws -> Document {
    try await request("docs/" + id.uuidString.lowercased())
  }
  func pin(_ id: UUID, pinned: Bool) async throws -> Bool {
    struct Update: Encodable { let pinned: Bool }
    struct Result: Decodable { let pinned: Bool }
    let result: Result = try await request(
      "docs/" + id.uuidString.lowercased() + "/pin", method: "PUT",
      body: JSONEncoder().encode(Update(pinned: pinned)))
    return result.pinned
  }
  func remove(_ document: Document) async throws {
    struct Deletion: Encodable { let sha: String }
    struct Result: Decodable { let deleted: Bool }
    let result: Result = try await request(
      "docs/" + document.id.uuidString.lowercased(), method: "DELETE",
      body: JSONEncoder().encode(Deletion(sha: document.sha)))
    guard result.deleted else { throw Problem("ノートを削除できませんでした。") }
  }
  func folders(_ change: FolderChange? = nil) async throws -> FolderState {
    if let change {
      return try await request("folders", method: "PUT", body: JSONEncoder().encode(change))
    }
    return try await request("folders")
  }
  func search(_ text: String, scope: String) async throws -> [Summary] {
    struct Page: Decodable {
      let items: [Summary]
      let next: Int?
    }
    var query = [URLQueryItem(name: "q", value: text)]
    if !scope.isEmpty { query.append(.init(name: "folder", value: scope)) }
    var cursor = 0
    var items = [Summary]()
    var seen = Set<UUID>()
    while true {
      try Task.checkCancellation()
      let (data, _) = try await exchange("search", cursor: cursor, query: query)
      let page = try JSONDecoder().decode(Page.self, from: data)
      items += page.items.filter { seen.insert($0.id).inserted }
      guard let next = page.next else { return items }
      guard next > cursor else { throw Problem("Invalid cursor.") }
      cursor = next
    }
  }
  func save(_ markdown: String, base: Document?, folder: String? = nil) async throws -> Document {
    struct Edit: Encodable {
      let markdown: String
      let sha: String?
      let folder: String?
    }
    return try await request(
      base.map { "docs/" + $0.id.uuidString.lowercased() } ?? "docs",
      method: base == nil ? "POST" : "PUT",
      body: JSONEncoder().encode(
        Edit(markdown: markdown, sha: base?.sha, folder: base == nil ? folder : nil)))
  }
}
