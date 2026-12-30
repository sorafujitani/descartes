import AppKit
import SwiftUI

struct NoteWindow: View {
  @ObservedObject var book: Notebook
  var showActions: () -> Void = {}
  var deleteNote: () -> Void = {}
  @AppStorage("windowTransparency") private var transparency = 0.28
  @State private var appearanceOpen = false
  @State private var hovering = false
  var body: some View {
    VStack(spacing: 0) {
      ZStack {
        Text(book.title.isEmpty ? "新規ノート" : book.title)
          // Wide enough for the toolbar on the right, so a narrow window never overlaps the title.
          .lineLimit(1).truncationMode(.tail).padding(.horizontal, 165)
          .font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
        HStack(spacing: 8) {
          Spacer()
          Button {
            book.editor.run("task")
          } label: {
            Image(systemName: "checklist")
          }
          .help("ToDoにする／チェックを切り替える (⌘Return)").accessibilityLabel("ToDoにする")
          Button(action: showActions) { Image(systemName: "command") }
            .help("操作とショートカット (⌘K)").accessibilityLabel("操作とショートカット")
            .popover(isPresented: $book.choosingFolder) {
              NoteFolderMenu(book: book, library: book.folders)
            }
          Button {
            appearanceOpen.toggle()
          } label: {
            Image(systemName: "slider.horizontal.3")
          }
          .help("ウィンドウの透明度").accessibilityLabel("ウィンドウの透明度")
          .popover(isPresented: $appearanceOpen) {
            VStack(alignment: .leading) {
              Text("背景の透明度").font(.headline)
              Slider(value: $transparency, in: 0...0.8, step: 0.05).accessibilityLabel("背景の透明度")
              Text("0% は不透明 · " + String(Int((transparency * 100).rounded())) + "%").font(.caption)
            }.padding().frame(width: 230).background(GlassSurface()).tint(
              Color(nsColor: Theme.accent))
          }
          Button {
            book.browse()
          } label: {
            Image(systemName: "square.on.square")
          }.help("文書を検索 (⌘P)").accessibilityLabel("文書を検索")
          Button {
            book.new()
          } label: {
            Image(systemName: "plus")
          }.help("新規 (⌘N)").accessibilityLabel("新規")
          Button {
            book.togglePin()
          } label: {
            Image(systemName: book.isPinned ? "pin.fill" : "pin")
              .foregroundStyle(
                book.isPinned ? Color(nsColor: Theme.accent) : Color(nsColor: Theme.text))
          }
          .help(book.isPinned ? "ピン留めを解除 (⌘⌥P)" : "ノートをピン留め (⌘⌥P)")
          .accessibilityLabel(book.isPinned ? "ピン留めを解除" : "ノートをピン留め")
          .disabled(!book.canPin)
          Button(action: deleteNote) { Image(systemName: "trash") }
            .help("ノートを削除 (⌘⇧D)").accessibilityLabel("ノートを削除")
            .disabled(!book.canDelete)
        }.padding(.trailing, 14).opacity(hovering ? 1 : 0.45).disabled(book.busy)
      }.frame(height: 38).onHover { hovering = $0 }
      Editor(book: book).frame(
        maxWidth: .infinity, maxHeight: .infinity)
      HStack {
        Text(book.status)
          .lineLimit(2).help(book.status).frame(maxWidth: .infinity, alignment: .leading)
        Text("\(book.characterCount) 文字").monospacedDigit().foregroundStyle(.secondary)
        HStack(spacing: 8) {
          Spacer()
          if book.vimEnabled && !book.busy {
            Text(book.vimMode.label)
              .font(.system(size: 10, weight: .medium, design: .monospaced))
              .foregroundStyle(.secondary)
              .accessibilityLabel("Vim: \(book.vimMode.label)")
          }
          Button {
            book.source.toggle()
          } label: {
            Image(systemName: book.source ? "textformat" : "textformat.size")
          }
          .help(book.source ? "ノート表示に戻る" : "Markdown記号を表示").accessibilityLabel("Markdown記号の表示を切り替え")
        }
        .frame(maxWidth: .infinity)
      }.font(.system(size: 11)).padding(.horizontal, 14).frame(minHeight: 25)
    }
    .buttonStyle(.plain)
    .foregroundStyle(Color(nsColor: Theme.text))
    .background(GlassSurface()).tint(Color(nsColor: Theme.accent))
    .ignoresSafeArea()
    .sheet(isPresented: $book.picking) { PickerSheet(book: book).presentationBackground(.clear) }
  }
}
@MainActor final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate,
  NSMenuItemValidation
{
  let book = Notebook(demo: CommandLine.arguments.contains("--demo"))
  var window: NSWindow!
  /// A small note window by default: quick to open and to keep beside other apps. A smaller
  /// window also costs less memory and GPU work for the translucent background and the editor.
  static let launchSize = NSSize(width: 520, height: 600)
  func applicationDidFinishLaunching(_ notification: Notification) {
    buildMenus()
    window = NSWindow(
      contentRect: NSRect(origin: .zero, size: Self.launchSize),
      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
      backing: .buffered, defer: false
    )
    window.title = book.demo ? "Descartes — Demo" : "Descartes"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.isOpaque = false
    window.backgroundColor = .clear
    window.appearance = NSAppearance(named: .darkAqua)
    window.minSize = NSSize(width: 420, height: 260)
    window.isReleasedWhenClosed = false
    window.center()
    // A new name, so a frame saved by older versions (often nearly full screen) is not restored;
    // after this, the window opens at the size and place where it was last closed.
    window.setFrameAutosaveName(book.demo ? "DescartesDemoWindow" : "DescartesWindow")
    window.contentView = NSHostingView(
      rootView: NoteWindow(
        book: book, showActions: { [weak self] in self?.showActions() },
        deleteNote: { [weak self] in self?.deleteNote() }))
    window.delegate = self
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    // Offer recovery before a network read can replace the editor.
    for draft in book.recoverableDrafts {
      let alert = NSAlert()
      let title = Notebook.title(of: draft.markdown)
      alert.messageText = "未保存の下書きを復元しますか？"
      alert.informativeText = (title.isEmpty ? "新規ノート" : title) + " · " + draft.updatedAt.formatted()
      alert.addButton(withTitle: "復元")
      alert.addButton(withTitle: "あとで")
      alert.addButton(withTitle: "下書きを破棄")
      switch alert.runModal() {
      case .alertFirstButtonReturn:
        if book.restoreDraft(draft) {
          book.refreshList()
          return
        }
      case .alertThirdButtonReturn: book.discardDraft(draft)
      default: break
      }
    }
    book.start()
  }
  @objc func newNote() { book.new() }
  @objc func searchNotes() { book.browse() }
  @objc func saveNote() { book.save() }
  @objc func chooseFolder() { book.choosingFolder = true }
  @objc func togglePin() {
    guard let window, window.isKeyWindow, window.attachedSheet == nil else { return }
    book.togglePin()
  }
  @objc func deleteNote() {
    guard let window, window.isKeyWindow, window.attachedSheet == nil else { return }
    Task {
      await book.deleteCurrent { document, dirty in
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "「\(document.title)」を削除しますか？"
        if dirty { alert.informativeText = "保存されていない変更も破棄されます。" }
        let cancel = alert.addButton(withTitle: "キャンセル")
        cancel.keyEquivalent = "\u{1b}"
        alert.addButton(withTitle: "削除").keyEquivalent = ""
        return await alert.beginSheetModal(for: window) == .alertSecondButtonReturn
      }
    }
  }
  @objc func codeOrEdit() { book.editor.run("code") }
  /// Editing commands run in the editor page; when it has focus, its own shortcuts handle the
  /// keys first and these menu items serve mouse use and the ⌘K panel.
  @objc func editorCommand(_ sender: NSMenuItem) {
    guard !book.picking, let command = sender.representedObject as? String else { return }
    book.editor.run(command)
  }
  @objc func editorFind(_ sender: NSMenuItem) {
    guard !book.picking, let action = sender.representedObject as? String else { return }
    book.editor.find(action)
  }
  @objc func zoomIn() { book.zoom = min(20, book.zoom + 1) }
  @objc func zoomOut() { book.zoom = max(5, book.zoom - 1) }
  @objc func actualSize() { book.zoom = 10 }
  @objc func toggleVim() {
    guard !book.busy, !book.picking else { return }
    book.vimMode = .normal
    book.vimEnabled.toggle()
    book.editor.sync()
    book.editor.focus()
  }
  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if item.action == #selector(chooseFolder) {
      return !book.busy && !book.picking && window?.attachedSheet == nil
    }
    if item.action == #selector(togglePin) {
      item.title = book.isPinned ? "ピン留めを解除" : "ノートをピン留め"
      return book.canPin && window?.isKeyWindow == true && window?.attachedSheet == nil
    }
    if item.action == #selector(deleteNote) {
      return book.canDelete && window?.isKeyWindow == true && window?.attachedSheet == nil
    }
    if item.action == #selector(toggleVim) {
      item.state = book.vimEnabled ? .on : .off
      return !book.busy && !book.picking
    }
    return true
  }
  /// Returns the window to the small default size, keeping its top-left corner in place.
  @objc func compactWindow() {
    guard let window else { return }
    var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: Self.launchSize))
    frame.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - frame.height)
    if let visible = window.screen?.visibleFrame {
      frame.origin.x = min(max(frame.minX, visible.minX), visible.maxX - frame.width)
      frame.origin.y = min(max(frame.minY, visible.minY), visible.maxY - frame.height)
    }
    window.setFrame(frame, display: true, animate: true)
  }

  @objc func showActions() {
    guard let view = window?.contentView, window.attachedSheet == nil,
      let main = NSApp.mainMenu
    else { return }
    let panel = NSMenu(title: "操作とショートカット")
    for section in main.items.compactMap(\.submenu)
    where ["File", "Edit", "Note", "View"].contains(section.title) {
      panel.addItem(.sectionHeader(title: section.title))
      for item in section.items where !item.isHidden {
        if let copy = item.copy() as? NSMenuItem { panel.addItem(copy) }
      }
    }
    let tips = NSMenu()
    for tip in [
      "Return：リストを続ける／空の項目で字下げを戻す・終了", "Tab / ⇧Tab：リストの字下げ／戻す",
      "⌘Return：行をToDoにする（選択した複数行もまとめて）／チェックを切り替える",
      "[] / 「」：行頭や箇条書きの後に入力するとToDo（- [ ] ）になる",
      "Return（```の後）：コードブロックを閉じて中に入力",
      "Return（見出しの先頭）：見出しの上に空行を入れる",
      "チェックボックスをクリック：チェックを切り替える",
      "⌘←：箇条書き・チェックの直後へ、もう一度で行頭へ",
      "選択して * _ ` ~ [：選択した文字を記号で囲む（[ はリンク）",
      "URLを選択した文字に貼り付け：リンク [文字](URL) にする",
      "クリック：リンクをブラウザで開く（⌥クリックで編集）",
      "⇧Return：リスト項目・引用の中で改行",
      "行末で Delete：次の項目の本文をつなげる",
      "⌘B・⌘I などをもう一度：書式を外す",
      "⌫：行頭の箇条書き・チェック記号をまとめて削除",
      "文書検索：←→でフォルダ、↑↓で選択、Returnで開く、Escで閉じる",
    ] {
      tips.addItem(withTitle: tip, action: nil, keyEquivalent: "")
    }
    if book.vimEnabled {
      for tip in [
        "Vim：i で入力 · Esc でノーマルモード · v / V で選択",
        "Vim：/ で本文内を検索 · :w または ⌘S で保存",
      ] {
        tips.addItem(withTitle: tip, action: nil, keyEquivalent: "")
      }
    }
    panel.addItem(withTitle: "入力・検索のキー操作", action: nil, keyEquivalent: "").submenu = tips
    panel.popUp(
      positioning: nil,
      at: NSPoint(
        x: max(8, view.bounds.width - 330), y: view.isFlipped ? 35 : view.bounds.height - 35),
      in: view)
  }
  func buildMenus() {
    let main = NSMenu()
    func submenu(_ title: String) -> NSMenu {
      let item = NSMenuItem()
      main.addItem(item)
      let menu = NSMenu(title: title)
      item.submenu = menu
      return menu
    }
    let app = submenu("Descartes")
    app.addItem(
      withTitle: "Quit Descartes", action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q")
    let file = submenu("File")
    for (name, key, action) in [
      ("新規ノート", "n", #selector(newNote)), ("ノートを検索…", "p", #selector(searchNotes)),
      ("保存", "s", #selector(saveNote)),
    ] {
      file.addItem(withTitle: name, action: action, keyEquivalent: key).target = self
    }
    let folder = file.addItem(
      withTitle: "フォルダを変更…", action: #selector(chooseFolder), keyEquivalent: "")
    folder.image = NSImage(systemSymbolName: "folder", accessibilityDescription: nil)
    folder.target = self
    let pin = file.addItem(
      withTitle: "ノートをピン留め", action: #selector(togglePin), keyEquivalent: "p")
    pin.keyEquivalentModifierMask = [.command, .option]
    pin.target = self
    let delete = file.addItem(
      withTitle: "ノートを削除…", action: #selector(deleteNote), keyEquivalent: "d")
    delete.keyEquivalentModifierMask = [.command, .shift]
    delete.target = self
    file.addItem(
      withTitle: "ウィンドウを閉じる", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    let edit = submenu("Edit")
    // Undo and find belong to the editor page (CodeMirror keeps its own history).
    for (title, command, key) in [("取り消す", "undo", "z"), ("やり直す", "redo", "Z")] {
      let item = edit.addItem(
        withTitle: title, action: #selector(editorCommand(_:)), keyEquivalent: key)
      item.target = self
      item.representedObject = command
    }
    for (title, action, key) in [
      ("カット", "cut:", "x"), ("コピー", "copy:", "c"), ("ペースト", "paste:", "v"),
      ("すべてを選択", "selectAll:", "a"),
    ] {
      edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
    }
    for (name, key, action) in [
      ("本文内を検索…", "f", "show"), ("次の一致", "g", "next"), ("前の一致", "G", "previous"),
    ] {
      let item = edit.addItem(withTitle: name, action: #selector(editorFind(_:)), keyEquivalent: key)
      item.target = self
      item.representedObject = action
    }
    let note = submenu("Note")
    note.addItem(
      withTitle: "インラインコード", action: #selector(codeOrEdit), keyEquivalent: "e"
    ).target = self
    let up = String(Character(UnicodeScalar(NSUpArrowFunctionKey)!))
    let down = String(Character(UnicodeScalar(NSDownArrowFunctionKey)!))
    for (name, key, command, flags) in [
      ("前の見出し", "[", "heading-prev", NSEvent.ModifierFlags([.command, .option])),
      ("次の見出し", "]", "heading-next", [.command, .option]),
      ("ToDoにする／チェックを切り替える", "\r", "task", [.command]),
      ("リンクを挿入", "l", "link", [.command]),
      ("インラインコード", "`", "code", [.command, .shift]),
      ("太字", "b", "bold", [.command]),
      ("斜体", "i", "italic", [.command]),
      ("取り消し線", "x", "strike", [.command, .shift]),
      ("行を上へ移動", up, "move-up", [.option]),
      ("行を下へ移動", down, "move-down", [.option]),
    ] {
      let item = note.addItem(
        withTitle: name, action: #selector(editorCommand(_:)), keyEquivalent: key)
      item.keyEquivalentModifierMask = flags
      item.target = self
      item.representedObject = command
    }
    let view = submenu("View")
    for (title, key, action) in [
      ("拡大", "+", #selector(zoomIn)), ("拡大", "=", #selector(zoomIn)),
      ("縮小", "-", #selector(zoomOut)), ("実際のサイズ", "0", #selector(actualSize)),
    ] {
      let item = view.addItem(withTitle: title, action: action, keyEquivalent: key)
      item.target = self
      if key == "=" {
        item.isHidden = true
        item.allowsKeyEquivalentWhenHidden = true
      }
    }
    view.addItem(.separator())
    view.addItem(withTitle: "Vimキーバインド", action: #selector(toggleVim), keyEquivalent: "")
      .target = self
    view.addItem(.separator())
    let compact = view.addItem(
      withTitle: "ウィンドウを標準の大きさに戻す", action: #selector(compactWindow), keyEquivalent: "0")
    compact.keyEquivalentModifierMask = [.command, .option]
    compact.target = self
    let help = submenu("Help")
    help.addItem(withTitle: "操作とショートカット…", action: #selector(showActions), keyEquivalent: "k")
      .target = self
    NSApp.mainMenu = main
  }
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    // Termination saves (and, if that fails, prompts) once, including Cmd-W and the red button.
    NSApp.terminate(nil)
    return false
  }
  func applicationDidBecomeActive(_ notification: Notification) {
    book.prefetchTitles()
  }
  func applicationDidResignActive(_ notification: Notification) {
    // Switching to another app saves at once instead of waiting for the idle delay.
    if book.dirty { book.persistCurrentDraft() }
    book.autosave()
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if book.busy || book.pinning {
      NSSound.beep()
      return .terminateCancel
    }
    guard book.dirty || book.saving else { return .terminateNow }
    // Finish the pending save first; ask before discarding only if it could not be saved.
    book.whenSaved(
      { DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) } },
      otherwise: { DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: false) } })
    return .terminateLater
  }
}
@main struct Descartes {
  @MainActor static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.setActivationPolicy(.regular)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}
