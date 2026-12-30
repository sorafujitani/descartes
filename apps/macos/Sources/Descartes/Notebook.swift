import AppKit
import SwiftUI

@MainActor final class Notebook: ObservableObject {
  /// Autosave waits for a pause in typing, but never leaves continuous typing unsaved for longer
  /// than `limit`. Every save is a Git commit, and GitHub limits content-creating requests (roughly
  /// 80 per minute and 500 per hour), so keystrokes are coalesced instead of saved one by one.
  /// Like the web app's autosave (apps/web/src/useAutosave.ts), it waits 10 s idle and 60 s at
  /// most: fewer, larger saves make fewer Git commits, and the wait never delays a save that
  /// matters, because switching to another app or note and quitting save at once.
  struct Timing {
    var idle: Duration = .seconds(10)
    var limit: Duration = .seconds(60)
    var retry: Duration = .seconds(30)
    var verify: Duration = .seconds(5)
  }
  typealias Store = (_ markdown: String, _ base: Document?) async throws -> Document
  /// Fetches the title list; `nil` means the list with the given ETag is still current.
  typealias Lister = (_ etag: String?) async throws -> TitleList?
  typealias Getter = (_ id: UUID) async throws -> Document
  typealias Pinner = (_ id: UUID, _ pinned: Bool) async throws -> Bool
  typealias Deleter = (_ document: Document) async throws -> Void

  // WebKit owns the editing surface. Publish only changes to the surrounding window,
  // not a full SwiftUI update and Unicode character count for every keystroke.
  var text = "# " {
    didSet {
      guard text != oldValue else { return }
      let nextTitle = Self.title(of: text)
      if nextTitle != title { title = nextTitle }
      updateDirty()
      scheduleAutosave()
      if !suppressDraftPersistence { scheduleDraft() }
      countTask?.cancel()
      let snapshot = text
      countTask = Task { [weak self] in
        do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
        let count = await Task.detached(priority: .utility) { snapshot.count }.value
        guard !Task.isCancelled, self?.characterCount != count else { return }
        self?.characterCount = count
      }
    }
  }
  @Published private(set) var characterCount = 2
  @Published private(set) var title = ""
  @Published private(set) var dirty = false
  @Published private(set) var base: Document? {
    didSet { updateDirty() }
  }
  private var countTask: Task<Void, Never>?
  @Published private(set) var revision = 0
  @Published var zoom = min(
    20, max(5, UserDefaults.standard.object(forKey: "noteZoomTenths") as? Int ?? 10))
  {
    didSet { UserDefaults.standard.set(zoom, forKey: "noteZoomTenths") }
  }
  @Published var source = false
  static let vimPreferenceKey = "vimKeybindingsEnabled"
  @Published var vimEnabled = UserDefaults.standard.bool(forKey: Notebook.vimPreferenceKey) {
    didSet { UserDefaults.standard.set(vimEnabled, forKey: Self.vimPreferenceKey) }
  }
  @Published var vimMode = VimMode.normal
  @Published var focusRequest = 0
  /// Blocking work (loading, switching documents). Saving never blocks typing.
  @Published var busy = false
  @Published private(set) var saving = false
  /// A cached note is editable immediately while this background request checks its SHA.
  @Published private(set) var revalidating = false
  /// Drafts found after a crash are listed for explicit user selection; none is restored here.
  @Published private(set) var recoverableDrafts: [NotebookDraft] = []
  /// A conflict stops autosave until an explicit save succeeds or another document is opened.
  @Published private(set) var paused = false
  @Published var picking = false
  @Published var message = ""
  var status: String {
    if !message.isEmpty && message != "保存しました" { return message }
    if paused { return "自動保存を停止中 · 内容を控えて開き直すか ⌘S で再試行" }
    if saving { return "保存中…" }
    if dirty { return title.isEmpty ? "タイトルを入力すると保存できます" : "未保存" }
    return message
  }
  @Published var query = ""
  @Published private(set) var items: [Summary] = []
  @Published private(set) var pinning = false
  private var lastListCheck: ContinuousClock.Instant?
  private var pinRevision = 0
  /// A background title refresh; unlike `busy`, it never blocks opening a listed note.
  @Published private(set) var refreshing = false
  let demo: Bool
  /// The editor page showing this notebook (see Editor.swift).
  let editor = EditorBridge()
  var timing = Timing()
  let folders: FolderLibrary
  @Published var searchBodies = false
  @Published var folderScope = ""
  @Published var choosingFolder = false
  @Published private(set) var newFolder: String?
  private let store: (String, Document?, String?) async throws -> Document
  private let lister: Lister
  private let getter: Getter
  private let pinner: Pinner
  private let deleter: Deleter
  private let listFile: URL
  private let noteCache: NoteCache
  private let draftStore: DraftStore
  private var listETag: String?
  private var refreshTask: Task<Void, Never>?
  private var verificationTask: Task<Void, Never>?
  private var verificationID = 0
  private var abandonedVerificationID: Int?
  private var saveTask: Task<Bool, Never>?
  private var inFlight: String?
  private var again = false
  private var autosaveTimer: Task<Void, Never>?
  private var dirtySince: ContinuousClock.Instant?
  private var suppressDraftPersistence = false

  /// `listFile` keeps the last title list (ids, titles and pins, never note bodies) so
  /// the picker has something to show before the network answers.
  init(
    demo: Bool, store: Store? = nil, lister: Lister? = nil, pinner: Pinner? = nil,
    listFile: URL? = nil, getter: Getter? = nil, deleter: Deleter? = nil,
    noteCacheDirectory: URL? = nil, draftDirectory: URL? = nil
  ) {
    self.demo = demo
    folders = FolderLibrary(demo: demo)
    if let store { self.store = { text, base, _ in try await store(text, base) } }
    else { self.store = { try await API(demo: demo).save($0, base: $1, folder: $2) } }
    self.lister = lister ?? { try await API(demo: demo).list(etag: $0) }
    self.getter = getter ?? { try await API(demo: demo).get($0) }
    self.pinner = pinner ?? { try await API(demo: demo).pin($0, pinned: $1) }
    self.deleter = deleter ?? { try await API(demo: demo).remove($0) }
    let destination =
      (try? API(demo: demo))?.origin
      ?? URL(string: demo ? "http://127.0.0.1:8788" : "https://configured.invalid")!
    self.noteCache = NoteCache(directory: noteCacheDirectory ?? NoteCache.directory(for: destination))
    self.draftStore = DraftStore(directory: draftDirectory ?? DraftStore.directory(for: destination))
    self.listFile =
      listFile
      ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appending(path: "Descartes/" + (demo ? "titles-demo.json" : "titles.json"))
    if let data = try? Data(contentsOf: self.listFile),
      let cached = try? JSONDecoder().decode(TitleList.self, from: data)
    {
      items = Summary.sorted(cached.items)
      listETag = cached.etag
    }
    recoverableDrafts = draftStore.all()
  }
  private func updateDirty() {
    let changed = text != (base?.markdown ?? "# ")
    if changed != dirty { dirty = changed }
  }
  private var draftToken = UUID()
  private var draftTimer: Task<Void, Never>?
  private func refreshDrafts() { recoverableDrafts = draftStore.all() }
  // Coalesce typing, including continuous IME input. Never enumerate or write files per key.
  private func scheduleDraft() {
    guard draftTimer == nil else { return }
    draftTimer = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
      self?.persistCurrentDraft()
    }
  }
  func persistCurrentDraft() {
    draftTimer?.cancel()
    draftTimer = nil
    guard !suppressDraftPersistence else { return }
    if !dirty {
      if inFlight == nil { discardCurrentDraft() }
      return
    }
    let draft = NotebookDraft(token: draftToken, id: base?.id, base: base, markdown: text, folder: newFolder)
    if !draftStore.save(draft) && (message.isEmpty || message == "保存しました") {
      message = "このMacに下書きを保存できませんでした"
    }
  }
  private func discardCurrentDraft() {
    draftTimer?.cancel()
    draftTimer = nil
    draftStore.remove(token: draftToken)
  }
  // Undo can return to the old base while a newer snapshot is on its way to the server.
  private var needsSave: Bool { dirty || (inFlight != nil && text != inFlight) }
  var isPinned: Bool {
    guard let id = base?.id else { return false }
    return items.first(where: { $0.id == id })?.pinned ?? (base?.pinned ?? false)
  }
  var canPin: Bool { base != nil && !busy && !picking && !pinning }
  var canDelete: Bool { base != nil && !busy && !picking && !pinning }
  static func title(of text: String) -> String {
    let first = text.prefix(while: { !$0.isNewline })
    return first.hasPrefix("# ") ? first.dropFirst(2).trimmingCharacters(in: .whitespaces) : ""
  }
  private var lastKey: String { demo ? "last-demo-document" : "last-document" }
  func confirmDiscard() -> Bool {
    let alert = NSAlert()
    alert.messageText = "保存できなかった変更を破棄しますか？"
    if !message.isEmpty { alert.informativeText = message }
    alert.addButton(withTitle: "編集に戻る")
    alert.addButton(withTitle: "破棄")
    return alert.runModal() == .alertSecondButtonReturn
  }
  /// Saves the current note first, then runs `action`. Asks before discarding only when the
  /// latest text could not be saved (untitled, conflicting or offline); `otherwise` runs on cancel.
  func whenSaved(_ action: @escaping () -> Void, otherwise: @escaping () -> Void = {}) {
    guard !busy else {
      NSSound.beep()
      otherwise()
      return
    }
    guard dirty || saveTask != nil else { return action() }
    busy = true
    Task {
      await flush()
      busy = false
      if !dirty {
        action()
      } else if confirmDiscard() {
        discardCurrentDraft()
        action()
      } else {
        otherwise()
      }
    }
  }
  private func load(_ document: Document?, textOverride: String? = nil) {
    autosaveTimer?.cancel()
    draftTimer?.cancel()
    draftTimer = nil
    verificationTask?.cancel()
    verificationTask = nil
    draftToken = UUID()
    verificationID += 1
    abandonedVerificationID = nil
    revalidating = false
    dirtySince = nil
    paused = false
    choosingFolder = false
    base = document
    newFolder = nil
    suppressDraftPersistence = true
    text = textOverride ?? document?.markdown ?? "# "
    suppressDraftPersistence = false
    focusRequest += 1
    revision += 1
    UserDefaults.standard.set(document?.id.uuidString, forKey: lastKey)
    // Show it in the editor page now, not only when SwiftUI next updates the view.
    editor.sync()
  }
  func start() {
    refreshList()
    if let raw = UserDefaults.standard.string(forKey: lastKey), let id = UUID(uuidString: raw) {
      open(id)
    }
  }
  var noteFolder: String {
    if let base { return folders.state.location(base.id) }
    return newFolder ?? "root"
  }

  func moveNote(to folder: String) {
    guard !busy, !folders.saving, !saving || base != nil else { return }
    guard folder != noteFolder else {
      choosingFolder = false
      return
    }
    if let base {
      folders.change(
        FolderChange(
          type: "move", id: base.id.uuidString.lowercased(), previous: noteFolder, folder: folder),
        for: self)
    } else {
      newFolder = folder == "root" ? nil : folder
      persistCurrentDraft()
      choosingFolder = false
    }
  }

  func reconcileFolders(_ state: FolderState) {
    if folderScope != "root" && !folderScope.isEmpty && !state.folders.contains(where: { $0.id == folderScope }) {
      folderScope = ""
    }
    if let newFolder, !state.folders.contains(where: { $0.id == newFolder }) {
      self.newFolder = nil
      persistCurrentDraft()
    }
  }
  func new() {
    let destination = folderScope
    whenSaved { [self] in
      picking = false
      message = ""
      load(nil)
      newFolder = folders.state.folders.first(where: { $0.id == destination })?.id
    }
  }
  func browse() {
    guard !busy else { return }
    query = ""
    message = ""
    picking = true
    refreshList()
  }
  private func persistTitleList() {
    try? FileManager.default.createDirectory(
      at: listFile.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? JSONEncoder().encode(TitleList(etag: listETag, items: items)).write(
      to: listFile, options: .atomic)
  }
  func prefetchTitles() {
    // Check other devices' pins on return, not just when the picker opens.
    if let lastListCheck, .now - lastListCheck < .seconds(15) { return }
    refreshList(quietly: true)
  }
  private func cancelListRefresh() {
    refreshTask?.cancel()
    refreshTask = nil
    refreshing = false
  }
  /// Revalidates the title list in the background. An unchanged list costs an empty 304.
  func refreshList(quietly: Bool = false) {
    guard refreshTask == nil, !pinning else { return }
    refreshing = true
    refreshTask = Task { [self] in
      defer {
        if !Task.isCancelled {
          refreshing = false
          refreshTask = nil
        }
      }
      do {
        let response = try await lister(listETag)
        guard !Task.isCancelled else { return }
        lastListCheck = .now
        pinRevision += 1
        guard let fresh = response else { return }
        let sorted = Summary.sorted(fresh.items)
        if sorted != items { items = sorted }
        listETag = fresh.etag
        persistTitleList()
      } catch {
        if !Task.isCancelled && (!quietly || picking) { message = error.localizedDescription }
      }
    }
  }
  /// Pin metadata can change without changing the body SHA. Use it before the next
  /// picker opens, but never let a slow read undo a newer pin or title-list response.
  private func readDocument(_ id: UUID) async throws -> Document {
    let version = pinRevision
    var document = try await getter(id)
    try Task.checkCancellation()
    guard document.id == id else { throw Problem("文書の応答が正しくありません。") }
    let row = items.first { $0.id == id }
    if pinning { return document }
    if version != pinRevision {
      if let row { document.pinned = row.pinned }
    } else if document.pinned != (row?.pinned ?? false) {
      applyPin(id, title: row?.title ?? document.title, pinned: document.pinned)
      listETag = nil
      persistTitleList()
    }
    return document
  }
  func open(_ id: UUID) {
    whenSaved { [self] in
      message = ""
      if let cached = noteCache.cached(id) {
        // The cached body is immediately editable; only its SHA is provisional.
        load(cached)
        picking = false
        revalidate(cached)
        return
      }
      busy = true
      Task { [self] in
        defer { self.busy = false }
        do {
          let document = try await self.readDocument(id)
          guard !Task.isCancelled else { return }
          self.noteCache.store(document)
          self.load(document)
          self.picking = false
        } catch {
          if (error as? Problem)?.status == 404 {
            self.noteCache.remove(id)
          }
          if !Task.isCancelled { self.message = error.localizedDescription }
        }
      }
    }
  }

  /// Checks a cached SHA in the background. A newer server body replaces an untouched cache;
  /// edited text stays on its old base and autosave pauses instead of overwriting it.
  private func revalidate(_ cached: Document) {
    verificationTask?.cancel()
    verificationID += 1
    let token = verificationID
    abandonedVerificationID = nil
    revalidating = true
    let task = Task { [self] in
      defer {
        if token == verificationID {
          verificationTask = nil
          revalidating = false
          abandonedVerificationID = nil
        }
      }
      do {
        let fresh = try await readDocument(cached.id)
        guard !Task.isCancelled, token == verificationID,
          base?.id == cached.id, base?.sha == cached.sha
        else { return }
        if fresh.sha == cached.sha {
          if fresh.pinned != cached.pinned { noteCache.store(fresh) }
          base = fresh
          return
        }
        _ = noteCache.store(fresh)
        if text == cached.markdown {
          // Starting a new revision also prevents the editor's Undo from returning to the cache.
          load(fresh)
        } else {
          paused = true
          message =
            "このノートは別の場所で更新されています。入力した内容は残したまま自動保存を停止します。"
          persistCurrentDraft()
        }
      } catch {
        guard !Task.isCancelled, token == verificationID,
          base?.id == cached.id, base?.sha == cached.sha
        else { return }
        if (error as? Problem)?.status == 404 {
          let local = text
          let edited = local != cached.markdown
          noteCache.remove(cached.id)
          if edited {
            let previousToken = draftToken
            load(nil, textOverride: local)
            draftToken = previousToken
            paused = true
            message = "元のノートは削除されました。⌘S で新規保存できます。"
            persistCurrentDraft()
          } else {
            load(nil)
          }
        }
        if !Task.isCancelled { message = error.localizedDescription }
      }
    }
    verificationTask = task
  }

  /// Waits briefly for a cached copy's check. If it is slow, the server still gets the cached SHA
  /// and can reject it; this is safer than silently replacing a newer remote body.
  private func waitForVerification() async {
    guard let pending = verificationTask, abandonedVerificationID != verificationID else { return }
    let token = verificationID
    let delay = timing.verify
    let race = AsyncStream<Bool> { continuation in
      Task {
        await pending.value
        continuation.yield(true)
        continuation.finish()
      }
      Task {
        try? await Task.sleep(for: delay)
        continuation.yield(false)
        continuation.finish()
      }
    }
    var finished = false
    for await result in race {
      finished = result
      break
    }
    if !finished, token == verificationID { abandonedVerificationID = token }
  }

  /// Recovery is intentionally opt-in. The caller must present `recoverableDrafts` and invoke
  /// this method after the user chooses one; applying a draft never performs a save by itself.
  @discardableResult func restoreDraft(_ draft: NotebookDraft) -> Bool {
    guard !busy, !dirty, !saving, draftStore.all().contains(draft) else { return false }
    // Retain the acknowledged SHA, not the SHA of a newer copy shown on screen.
    load(draft.base, textOverride: draft.markdown)
    newFolder = draft.folder
    draftToken = draft.token
    paused = true
    recoverableDrafts.removeAll { $0.token == draft.token }
    message = "下書きを復元しました。⌘S で保存できます。"
    if let recoveryBase = draft.base { revalidate(recoveryBase) }
    return true
  }

  func discardDraft(_ draft: NotebookDraft) {
    guard recoverableDrafts.contains(draft) else { return }
    draftStore.remove(draft)
    refreshDrafts()
  }
  private func applyPin(_ id: UUID, title: String, pinned: Bool) {
    let row = Summary(id: id, title: title, pinned: pinned)
    items = Summary.sorted(items.filter { $0.id != id } + [row])
  }
  @discardableResult func setPinned(_ id: UUID, pinned: Bool) -> Task<Void, Never>? {
    guard !busy, !pinning else { return nil }
    let existing = items.first { $0.id == id }
    guard let title = existing?.title ?? (base?.id == id ? base?.title : nil) else { return nil }

    // Publish the new order in the same event as the click. Keep both disk caches and
    // the ETag at their confirmed values until the server acknowledges the change.
    let previous = items
    let interrupted = refreshing
    cancelListRefresh()
    pinning = true
    message = ""
    applyPin(id, title: title, pinned: pinned)
    return Task {
      defer {
        pinRevision += 1
        pinning = false
        if interrupted { refreshList(quietly: true) }
      }
      do {
        let next = try await pinner(id, pinned)
        if next != pinned { applyPin(id, title: title, pinned: next) }
        if var current = base, current.id == id {
          current.pinned = next
          base = current
        }
        if var cached = noteCache.cached(id) {
          cached.pinned = next
          _ = noteCache.store(cached)
        }
        listETag = nil
        persistTitleList()
      } catch {
        items = previous
        message = error.localizedDescription
      }
    }
  }
  func togglePin() {
    guard canPin, let id = base?.id else { return }
    setPinned(id, pinned: !isPinned)
  }
  func deleteCurrent(confirm: (Document, Bool) async -> Bool) async {
    guard canDelete, let document = base else { return }
    busy = true
    editor.sync()
    autosaveTimer?.cancel()
    defer {
      busy = false
      editor.sync()
      if dirty && !paused { scheduleAutosave() }
    }
    let owner = revision
    guard await confirm(document, dirty), revision == owner else { return }

    // Wait for the write already in flight, without submitting drafts queued for autosave.
    _ = await saveTask?.value
    do {
      guard revision == owner, let current = base, current.id == document.id else { return }
      verificationTask?.cancel()
      try await deleter(current)
      // An older title refresh must not restore the deleted item to memory or disk.
      noteCache.remove(document.id)
      discardCurrentDraft()
      cancelListRefresh()
      items.removeAll { $0.id == document.id }
      listETag = nil
      persistTitleList()
      load(nil)
      message = "削除しました"
    } catch {
      if (error as? Problem)?.status == 404 { noteCache.remove(document.id) }
      message = error.localizedDescription
      if (error as? Problem)?.status == 409 {
        noteCache.remove(document.id)
        paused = dirty
      }
    }
  }
  /// Explicit save (⌘S). It also retries after a conflict or a failed autosave.
  func save() {
    guard !title.isEmpty else {
      message = "1行目に「# タイトル」を入力してください。"
      return
    }
    guard needsSave, !busy else { return }
    paused = false
    Task { if !busy { await flush(explicit: true) } }
  }
  /// Saves quietly when allowed: untitled drafts and paused (conflicting) notes are left alone.
  func autosave() {
    dirtySince = nil
    guard !paused, !busy, needsSave, !title.isEmpty else { return }
    Task { if !busy { await flush() } }
  }
  private func scheduleAutosave(after delay: Duration? = nil) {
    autosaveTimer?.cancel()
    guard needsSave else {
      dirtySince = nil
      return
    }
    let now = ContinuousClock.now
    let since = dirtySince ?? now
    dirtySince = since
    let wait = delay ?? min(timing.idle, max(.zero, since + timing.limit - now))
    autosaveTimer = Task { [weak self] in
      do { try await Task.sleep(for: wait) } catch { return }
      self?.autosave()
    }
  }
  /// Saves the latest text, one request at a time, each based on the SHA acknowledged by the
  /// previous one. A call during a save joins it and, if the text changed since that save started,
  /// queues exactly one more save of the newest text. Returns `false` when saving failed.
  @discardableResult func flush(explicit: Bool = false) async -> Bool {
    if let active = saveTask {
      if text != inFlight { again = true }
      return await active.value
    }
    guard dirty else { return true }
    let task = Task { [self] () -> Bool in
      defer {
        saveTask = nil
        inFlight = nil
        saving = false
      }
      // Install saveTask before suspending so concurrent saves join this verification.
      let owner = revision
      await waitForVerification()
      guard owner == revision, !paused else { return false }
      while true {
        let draft = text
        let original = base
        guard draft != (original?.markdown ?? "# ") else { return true }
        guard !Self.title(of: draft).isEmpty else { return false }
        inFlight = draft
        again = false
        do {
          var document = try await store(draft, original, newFolder)
          if original == nil, let newFolder { folders.created(document.id, in: newFolder) }
          if !document.pinned, original?.id == document.id, original?.pinned == true {
            document.pinned = true
          }
          // Cache every acknowledged response, even if the user has already switched notes.
          _ = noteCache.store(document)
          guard owner == revision else { return true }
          // The response acknowledges only the submitted snapshot, never newer keystrokes.
          base = document
          newFolder = nil
          inFlight = nil
          message = explicit && !busy ? "保存しました" : ""
          UserDefaults.standard.set(document.id.uuidString, forKey: lastKey)
          if !dirty {
            autosaveTimer?.cancel()
            dirtySince = nil
          }
          persistCurrentDraft()
        } catch {
          guard owner == revision else { return false }
          persistCurrentDraft()
          message = error.localizedDescription
          if (error as? Problem)?.status == 409 {
            // Retrying cannot resolve a conflict; keep the draft and wait for the user.
            if let id = original?.id { noteCache.remove(id) }
            paused = true
          } else {
            scheduleAutosave(after: timing.retry)
          }
          return false
        }
        if !again { return true }
      }
    }
    saving = true
    saveTask = task
    return await task.value
  }
}
