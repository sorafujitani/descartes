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
  @Published var items: [Summary] = []
  /// A background title refresh; unlike `busy`, it never blocks opening a listed note.
  @Published private(set) var refreshing = false
  let demo: Bool
  /// The editor page showing this notebook (see Editor.swift).
  let editor = EditorBridge()
  var timing = Timing()
  private let store: Store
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

  /// `listFile` keeps the last complete title list (ids and titles only, never note bodies) so
  /// the picker has something to show before the network answers.
  init(
    demo: Bool, store: Store? = nil, lister: Lister? = nil, pinner: Pinner? = nil,
    listFile: URL? = nil, getter: Getter? = nil, deleter: Deleter? = nil,
    noteCacheDirectory: URL? = nil, draftDirectory: URL? = nil
  ) {
    self.demo = demo
    self.store = store ?? { try await API(demo: demo).save($0, base: $1) }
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
    let draft = NotebookDraft(token: draftToken, id: base?.id, base: base, markdown: text)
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
  var canPin: Bool { base != nil && !busy && !picking }
  var canDelete: Bool { base != nil && !busy && !picking }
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
    base = document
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
  func new() {
    whenSaved { [self] in
      picking = false
      message = ""
      load(nil)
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
  /// Revalidates the title list in the background. An unchanged list costs an empty 304.
  func refreshList() {
    guard refreshTask == nil else { return }
    refreshing = true
    refreshTask = Task { [self] in
      defer {
        if !Task.isCancelled {
          refreshing = false
          refreshTask = nil
        }
      }
      do {
        guard let fresh = try await lister(listETag), !Task.isCancelled else { return }
        items = Summary.sorted(fresh.items)
        listETag = fresh.etag
        persistTitleList()
      } catch {
        if !Task.isCancelled { message = error.localizedDescription }
      }
    }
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
          let document = try await self.getter(id)
          guard !Task.isCancelled else { return }
          guard document.id == id else { throw Problem("文書の応答が正しくありません。") }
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
        let fresh = try await getter(cached.id)
        guard !Task.isCancelled, token == verificationID,
          base?.id == cached.id, base?.sha == cached.sha
        else { return }
        guard fresh.id == cached.id else { throw Problem("文書の応答が正しくありません。") }
        if fresh.sha == cached.sha {
          var verified = fresh
          // A pin response may have won the race with this read; do not revert it.
          verified.pinned = base?.pinned ?? fresh.pinned
          if verified.pinned != cached.pinned { noteCache.store(verified) }
          base = verified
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
  func setPinned(_ id: UUID, pinned: Bool) async {
    guard !busy else { return }
    busy = true
    message = ""
    defer { busy = false }
    do {
      let next = try await pinner(id, pinned)
      // An older title refresh must not revert the new pin state.
      refreshTask?.cancel()
      refreshTask = nil
      refreshing = false
      if var current = base, current.id == id {
        current.pinned = next
        base = current
      }
      if var cached = noteCache.cached(id) {
        cached.pinned = next
        _ = noteCache.store(cached)
      }
      if let index = items.firstIndex(where: { $0.id == id }) {
        items[index].pinned = next
      } else if let current = base, current.id == id {
        items.append(Summary(id: current.id, title: current.title, pinned: next))
      }
      items = Summary.sorted(items)
      listETag = nil
      persistTitleList()
    } catch {
      message = error.localizedDescription
    }
  }
  func togglePin() {
    guard canPin, let id = base?.id else { return }
    let next = !isPinned
    Task { await setPinned(id, pinned: next) }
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
      refreshTask?.cancel()
      refreshTask = nil
      refreshing = false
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
          var document = try await store(draft, original)
          if !document.pinned, original?.id == document.id, original?.pinned == true {
            document.pinned = true
          }
          // Cache every acknowledged response, even if the user has already switched notes.
          _ = noteCache.store(document)
          guard owner == revision else { return true }
          // The response acknowledges only the submitted snapshot, never newer keystrokes.
          base = document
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
