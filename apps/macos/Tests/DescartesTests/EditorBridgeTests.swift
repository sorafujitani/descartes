import AppKit
import WebKit
import XCTest

@testable import Descartes

/// The Mac editor is the web app's CodeMirror editor in a WKWebView (its editing behaviour is
/// tested in Chromium and WebKit by the Storybook suite). These tests cover the Mac side: the
/// page loads from the app's scheme, notes and modes reach it, edits and commands come back to
/// the notebook, and images load only through the authenticated asset path.
@MainActor final class EditorHarness {
  let book: Notebook
  let view: WKWebView
  let window: NSWindow
  init(
    _ markdown: String, book existing: Notebook? = nil,
    images: ((String) async throws -> Data)? = nil
  ) async throws {
    _ = NSApplication.shared
    // Saves succeed in memory, so switching notes never needs the discard alert.
    book = existing ?? Notebook(demo: true) { markdown, base in
      Document(id: base?.id ?? UUID(), title: Notebook.title(of: markdown), markdown: markdown, sha: UUID().uuidString)
    }
    book.text = markdown
    book.editor.book = book
    view = book.editor.makeWebView(demo: true, images: images)
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 700, height: 500), styleMask: [.titled],
      backing: .buffered, defer: false)
    window.contentView = view
    try await until("the editor page is ready") { self.book.editor.ready }
    try await until("the note is shown") { try await self.js("window.descartes.text()") as? String == markdown }
  }
  func js(_ script: String) async throws -> Any? { try await view.evaluateJavaScript(script) }
  func count(_ selector: String) async throws -> Int {
    try await js("document.querySelectorAll('\(selector)').length") as? Int ?? -1
  }
  /// Waits for an asynchronous condition (page loads and messages arrive on the run loop).
  func until(
    _ what: String, timeout: Double = 10, _ condition: @escaping () async throws -> Bool
  ) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if try await condition() { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTFail("Timed out: \(what)")
  }
  /// Types like the keyboard does (a DOM input event in the editor), after placing the caret.
  func type(_ text: String, at caret: Int) async throws {
    _ = try await js(
      "window.descartes.focus(); window.descartes.select(\(caret), \(caret));"
        + "document.execCommand('insertText', false, \(String(reflecting: text)))")
  }
  func press(_ key: String, keyCode: Int = 0, control: Bool = false) async throws {
    _ = try await js(
      "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {"
        + "key: \(String(reflecting: key)), keyCode: \(keyCode), ctrlKey: \(control), "
        + "bubbles: true, cancelable: true }))")
  }
  /// Route ASCII keys through AppKit and WKWebView using the US ANSI virtual key codes.
  func pressNative(_ keys: String, with flags: NSEvent.ModifierFlags = []) throws {
    let base = Array("`1234567890-=qwertyuiop[]\\asdfghjkl;'zxcvbnm,./")
    let shifted = Array("~!@#$%^&*()_+QWERTYUIOP{}|ASDFGHJKL:\"ZXCVBNM<>?")
    let codes: [UInt16] = [
      50, 18, 19, 20, 21, 23, 22, 26, 28, 25, 29, 27, 24,
      12, 13, 14, 15, 17, 16, 32, 34, 31, 35, 33, 30, 42,
      0, 1, 2, 3, 5, 4, 38, 40, 37, 41, 39,
      6, 7, 8, 9, 11, 45, 46, 43, 47, 44,
    ]
    for key in keys {
      let index = base.firstIndex(of: key) ?? shifted.firstIndex(of: key)
      let code: UInt16
      let modifiers: NSEvent.ModifierFlags
      switch key {
      case "\u{1b}": (code, modifiers) = (53, [])
      case " ": (code, modifiers) = (49, [])
      case "\r": (code, modifiers) = (36, [])
      default:
        let keyIndex = try XCTUnwrap(index, "Unsupported test key: \(key)")
        (code, modifiers) = (codes[keyIndex], base[keyIndex] == key ? [] : .shift)
      }
      let value = String(key)
      let event = try XCTUnwrap(
        NSEvent.keyEvent(
          with: .keyDown, location: .zero, modifierFlags: modifiers.union(flags),
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
          context: nil, characters: value, charactersIgnoringModifiers: value, isARepeat: false, keyCode: code))
      window.sendEvent(event)
    }
  }
}

final class EditorBridgeTests: XCTestCase {
  @MainActor func testClickOpensLinkInBrowserWithoutNavigatingTheNote() async throws {
    let text = "# T\n[サイト](https://example.org/path?q=1#part)\nhttps://example.com/test"
    let editor = try await EditorHarness(text)
    var urls: [String] = []
    editor.book.editor.openExternal = { urls.append($0.absoluteString) }
    try await editor.until("live links") { try await editor.count("[data-note-link]") == 2 }
    editor.window.makeFirstResponder(editor.view)
    _ = try await editor.js("window.descartes.focus(); window.descartes.select(0, 0)")
    for index in 0..<2 {
      let point = try await editor.js("""
        (() => {
          const rect = document.querySelectorAll('[data-note-link]')[\(index)].getBoundingClientRect();
          return [rect.x + 3, rect.y + rect.height / 2];
        })()
        """)
      let coords = try XCTUnwrap(point as? [Double])
      let location = NSPoint(x: coords[0], y: editor.view.bounds.height - coords[1])
      for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
        let event = try XCTUnwrap(
          NSEvent.mouseEvent(
            with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: editor.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        if type == .leftMouseDown {
          editor.view.mouseDown(with: event)
          _ = try await editor.js("document.body.offsetHeight")
        } else {
          editor.view.mouseUp(with: event)
        }
      }
      try await editor.until("browser request", timeout: 2) { urls.count > index }
    }
    XCTAssertEqual(urls, ["https://example.org/path?q=1#part", "https://example.com/test"])
    XCTAssertEqual(editor.view.url, EditorScheme.page)
    XCTAssertEqual(editor.book.text, text)
  }

  @MainActor func testTheNoteIsShownWithLiveMarkdown() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let editor = try await EditorHarness("# 買い物\n- [ ] 牛乳\n- [x] 卵\n- 箇条書き\n> 引用\n```\ncode\n```")
    let checkboxes = try await editor.count(".cm-task-checkbox")
    let bullets = try await editor.count(".cm-bullet")
    let quotes = try await editor.count(".cm-quote-bar")
    let code = try await editor.count(".cm-code-line")
    XCTAssertEqual([checkboxes, bullets, quotes, code], [2, 1, 1, 3])
    // The page is transparent so the window's glass background shows through.
    let background = try await editor.js("getComputedStyle(document.body).backgroundColor")
    XCTAssertEqual(background as? String, "rgba(0, 0, 0, 0)")
  }

  @MainActor func testShortDelimiterAtEndOfCodeIsStillVisible() async throws {
    let editor = try await EditorHarness("# T\n\n~~~~\ncode\n~~~")
    let content = try await editor.js("document.querySelector('.cm-content').textContent")
    XCTAssertTrue((content as? String)?.hasSuffix("~~~") == true)
    let hidden = try await editor.count(".cm-fence-hidden")
    XCTAssertEqual(hidden, 1)
  }

  @MainActor func testAnOpenedNoteStartsWithTheCaretBelowItsTitle() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let editor = try await EditorHarness("# daily\n\ntask")
    // Type without placing the caret first: the text lands on the empty line under the title.
    _ = try await editor.js(
      "window.descartes.focus(); document.execCommand('insertText', false, 'メモ')")
    try await editor.until("typed below the title") { editor.book.text == "# daily\nメモ\ntask" }
  }

  @MainActor func testLongNoteSplicesKeepEmojiAndUndoInSync() async throws {
    let initial = "# Memo\n" + String(repeating: "長い日本語のメモ😀\n", count: 600)
    let editor = try await EditorHarness(initial)
    let position = initial.utf16.count
    try await editor.type("牛乳🥛", at: position)
    try await editor.until("appended") { editor.book.text == initial + "牛乳🥛" }
    _ = try await editor.js("window.descartes.select(\(position), \(position + 2))")
    editor.book.editor.run("bold")
    try await editor.until("formatted") { editor.book.text == initial + "**牛乳**🥛" }
    editor.book.editor.run("undo")
    try await editor.until("undo") { editor.book.text == initial + "牛乳🥛" }
  }

  @MainActor func testCRLFTitleAndListUseDocumentOffsets() async throws {
    let editor = try await EditorHarness("# 日誌\r\n本文")
    _ = try await editor.js(
      "window.descartes.focus(); document.execCommand('insertText', false, '朝')")
    try await editor.until("before first body character") {
      editor.book.text == "# 日誌\r\n朝本文"
    }
    let list = "# 日誌\r\n- 買い物"
    _ = try await editor.js("window.descartes.load(\(String(reflecting: list)), \(list.utf16.count))")
    try await editor.until("list loaded") { try await editor.js("window.descartes.text()") as? String == list }
    try await editor.press("Enter", keyCode: 13)
    try await editor.until("continue with CRLF") { editor.book.text == list + "\r\n- " }
  }

  @MainActor func testLateChangeCannotOverwriteAnotherNote() async throws {
    let editor = try await EditorHarness("# first")
    let old = editor.book.revision
    editor.book.new()
    try await editor.until("new note mounted") {
      try await editor.js("window.descartes.text()") as? String == "# "
    }
    XCTAssertNotEqual(editor.book.revision, old)
    var received = false
    editor.book.editor.observe = { if $0 == "change" { received = true } }
    _ = try await editor.js("""
      window.webkit.messageHandlers.descartes.postMessage({
        type: 'change', revision: \(old), markdown: '# stale', persist: true
      }); true
      """)
    try await editor.until("late edit delivered") { received }
    XCTAssertEqual(editor.book.text, "# ")
    try await editor.type("second", at: 2)
    try await editor.until("current edit delivered") { editor.book.text == "# second" }
  }

  @MainActor func testANoteOpenedWhileBusyGetsTheCaretOnceEditable() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let editor = try await EditorHarness("# T")
    // The notebook opens a note while it is still busy, so the page is read-only at first and
    // cannot take focus; nobody asks for focus again when it becomes editable.
    _ = try await editor.js(
      "window.descartes.load('# daily\\n\\ntask'); window.descartes.configure({ readOnly: true })")
    try await editor.until("the note is shown read-only") {
      try await editor.js("document.querySelector('.cm-content').contentEditable") as? String
        == "false"
    }
    _ = try await editor.js("window.descartes.configure({ readOnly: false })")
    try await editor.until("editable") {
      try await editor.js("document.querySelector('.cm-content').contentEditable") as? String
        == "true"
    }
    _ = try await editor.js("document.execCommand('insertText', false, 'メモ')")
    try await editor.until("typed below the title") { editor.book.text == "# daily\nメモ\ntask" }
  }

  @MainActor func testTypingAndMenuCommandsReachTheNotebook() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let editor = try await EditorHarness("# T\n- [ ] 牛乳\n- [ ] 卵")
    let book = editor.book
    // Typing updates the notebook (the shortcuts themselves are covered by the browser tests).
    try await editor.type("\n- [ ] パン", at: (book.text as NSString).length)
    try await editor.until("typed text") { book.text == "# T\n- [ ] 牛乳\n- [ ] 卵\n- [ ] パン" }
    // Menu commands run in the page: check the todo, then undo it.
    _ = try await editor.js("window.descartes.select(6, 6)")
    book.editor.run("task")
    try await editor.until("checked") { book.text.hasPrefix("# T\n- [x] 牛乳") }
    book.editor.run("undo")
    try await editor.until("undone") { book.text.hasPrefix("# T\n- [ ] 牛乳") }
    _ = try await editor.js("window.descartes.select(10, 12)")
    book.editor.run("bold")
    try await editor.until("bold") { book.text.contains("**牛乳**") }
    book.editor.run("move-down")
    try await editor.until("moved") { book.text.hasSuffix("- [ ] **牛乳**\n- [ ] パン") }
    XCTAssertTrue(book.dirty)
  }

  @MainActor func testReadOnlySourceZoomAndNewNotes() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let editor = try await EditorHarness("# T\n- [ ] 牛乳")
    let book = editor.book
    // Read-only while the notebook is busy (loading or switching notes).
    book.busy = true
    book.editor.sync()
    try await editor.until("read-only") {
      try await editor.js("document.querySelector('.cm-content').contentEditable") as? String
        == "false"
    }
    book.busy = false
    book.source = true
    book.zoom = 15
    book.editor.sync()
    try await editor.until("raw Markdown") { try await editor.count(".cm-task-checkbox") == 0 }
    let size = try await editor.js("getComputedStyle(document.documentElement).fontSize")
    XCTAssertEqual(size as? String, "22.5px")
    book.source = false
    book.new()
    try await editor.until("a new note") {
      try await editor.js("window.descartes.text()") as? String == "# "
    }
  }
}

final class VimCommandTests: XCTestCase {
  @MainActor func testVimEditingInTheMacEditor() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let key = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: key)
    defer { UserDefaults.standard.set(previous, forKey: key) }
    UserDefaults.standard.removeObject(forKey: key)
    let editor = try await EditorHarness("# T\n**milk**\n- [ ] tea")
    let book = editor.book
    XCTAssertFalse(book.vimEnabled)
    book.vimEnabled = true
    book.editor.sync()
    try await editor.until("Vim normal mode") { try await editor.count(".cm-vimMode") == 1 }
    XCTAssertTrue(Notebook(demo: true).vimEnabled)
    let checkboxes = try await editor.count(".cm-task-checkbox")
    XCTAssertEqual(checkboxes, 1, "Vim keeps live Markdown enabled")

    _ = try await editor.js("window.descartes.focus()")
    try await editor.press("Tab", keyCode: 9)
    XCTAssertEqual(book.text, "# T\n**milk**\n- [ ] tea")
    try await editor.press("l")
    try await editor.press("l")
    try await editor.press("c")
    try await editor.press("i")
    try await editor.press("w")
    try await editor.until("change inside a formatted word") {
      book.vimMode == .insert && book.text == "# T\n****\n- [ ] tea"
    }
    _ = try await editor.js("document.execCommand('insertText', false, '牛乳')")
    try await editor.until("inserted Japanese text", timeout: 2) { book.text.contains("牛乳") }
    XCTAssertEqual(book.text, "# T\n**牛乳**\n- [ ] tea")
    try await editor.press("Escape", keyCode: 27)
    try await editor.until("back in normal mode") { book.vimMode == .normal }
    try await editor.press("v", control: true)
    try await editor.until("visual block mode") { book.vimMode == .blockwise }
    try await editor.press("Escape", keyCode: 27)
    try await editor.press("V")
    try await editor.until("visual line mode") { book.vimMode == .linewise }
    try await editor.press("d")
    try await editor.until("deleted the selected line") { book.text == "# T\n- [ ] tea" }
    try await editor.press("u")
    try await editor.until("Vim undo", timeout: 2) { book.text.contains("牛乳") }
    XCTAssertEqual(book.text, "# T\n**牛乳**\n- [ ] tea")
    try await editor.press("r", control: true)
    try await editor.until("Vim redo") { book.text == "# T\n- [ ] tea" }
    try await editor.press("G")
    try await editor.press("0")
    try await editor.until("task marker is visible under the Vim caret") {
      try await editor.js("document.querySelector('.cm-line:last-child')?.textContent") as? String
        == "- [ ] tea"
    }

    book.vimEnabled = false
    book.editor.sync()
    try await editor.until("Vim disabled") { try await editor.count(".cm-vimMode") == 0 }
    book.editor.run("undo")
    try await editor.until("undo history survived toggling") { book.text == "# T\n**牛乳**\n- [ ] tea" }
    try await editor.type("!", at: 3)
    try await editor.until("regular typing after disabling Vim") { book.text.hasPrefix("# T!\n") }
  }

  @MainActor func testVimCommandsAreNotInsertedAsText() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let key = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: key)
    defer { UserDefaults.standard.set(previous, forKey: key) }
    UserDefaults.standard.set(true, forKey: key)
    let original = "# T\nalpha beta"
    let editor = try await EditorHarness(original)
    let book = editor.book
    try await editor.until("Vim enabled") { try await editor.count(".cm-vimMode") == 1 }
    editor.window.makeFirstResponder(editor.view)

    // WKWebView can deliver IME text without a usable keydown. Normal mode must not insert it.
    try await editor.type("a", at: 4)
    let unchanged = try await editor.js("window.descartes.text()") as? String
    XCTAssertEqual(unchanged, original)

    try editor.pressNative("ea")
    try await editor.until("a enters Insert mode") { book.vimMode == .insert }
    _ = try await editor.js("document.execCommand('insertText', false, '!')")
    try await editor.until("e moved to the end of alpha, a appended after it") {
      book.text == "# T\nalpha! beta"
    }
    try editor.pressNative("\u{1b}")
    try await editor.until("Escape returns to Normal") { book.vimMode == .normal }
    try editor.pressNative("i")
    try await editor.until("i enters Insert mode") { book.vimMode == .insert }
    _ = try await editor.js("document.execCommand('insertText', false, '日')")
    try await editor.until("Insert still accepts Japanese text") { book.text == "# T\nalpha日! beta" }
  }

  @MainActor func testVimCommandFamiliesThroughNativeKeyEvents() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let key = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: key)
    defer { UserDefaults.standard.set(previous, forKey: key) }
    UserDefaults.standard.set(true, forKey: key)
    struct Fixtures: Decodable {
      struct Scenario: Decodable {
        let name: String
        let body: String
        let keys: String
        let expect: String
      }
      let vimScenarios: [Scenario]
    }
    let fixture = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent()
      .appending(path: "tests/fixtures/editing-scenarios.json")
    let scenarios = try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: fixture)).vimScenarios
    let editor = try await EditorHarness("# T\nstart")
    try await editor.until("Vim enabled") { try await editor.count(".cm-vimMode") == 1 }
    editor.window.makeFirstResponder(editor.view)
    for example in scenarios {
      let markdown = "# T\n" + example.body
      let expected = "# T\n" + example.expect
      _ = try await editor.js("window.descartes.load(\(String(reflecting: markdown)), 4)")
      try await editor.until("loaded: \(example.name)") {
        try await editor.js("window.descartes.text()") as? String == markdown
      }
      try editor.pressNative(example.keys)
      try await editor.until(example.name, timeout: 2) {
        try await editor.js("window.descartes.text()") as? String == expected
      }
      let actual = try await editor.js("window.descartes.text()") as? String
      XCTAssertEqual(actual, expected, example.name)
    }
  }

  @MainActor func testShiftCommandLeftStopsAfterANestedBulletInVimInsertMode() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let key = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: key)
    defer { UserDefaults.standard.set(previous, forKey: key) }
    UserDefaults.standard.set(true, forKey: key)
    // Vim reveals the syntax of the caret line, so the line's visual start is after the indentation.
    let markdown = "# T\n- 自分\n  - もっと多くの人"
    let editor = try await EditorHarness(markdown)
    try await editor.until("Vim enabled") { try await editor.count(".cm-vimMode") == 1 }
    editor.window.makeFirstResponder(editor.view)
    _ = try await editor.js("window.descartes.focus(); window.descartes.select(\(markdown.count), \(markdown.count))")
    try editor.pressNative("A")
    try await editor.until("Insert mode") { editor.book.vimMode == .insert }
    let left = String(Character(UnicodeScalar(NSLeftArrowFunctionKey)!))
    let event = try XCTUnwrap(
      NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [.command, .shift],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: editor.window.windowNumber,
        context: nil, characters: left, charactersIgnoringModifiers: left, isARepeat: false,
        keyCode: 123))
    editor.window.sendEvent(event)
    try await editor.until("selected the item text") {
      try await editor.js("window.getSelection().toString()") as? String == "もっと多くの人"
    }
  }

  @MainActor func testNativeVisualBlockAndControlBindings() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let preference = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: preference)
    defer { UserDefaults.standard.set(previous, forKey: preference) }
    UserDefaults.standard.set(true, forKey: preference)
    let editor = try await EditorHarness("# T\nalpha\nbravo\ncharlie")
    let book = editor.book
    try await editor.until("Vim enabled") { try await editor.count(".cm-vimMode") == 1 }
    editor.window.makeFirstResponder(editor.view)
    _ = try await editor.js("window.descartes.focus()")

    try editor.pressNative("v", with: .control)
    try await editor.until("Control-V enters block mode") { book.vimMode == .blockwise }
    try editor.pressNative("jjI-\u{1b}")
    try await editor.until("block insertion applies to all selected lines") {
      book.vimMode == .normal && book.text == "# T\n-alpha\n-bravo\n-charlie"
    }
    try editor.pressNative("u")
    try await editor.until("undo block insert") { book.text == "# T\nalpha\nbravo\ncharlie" }
    try editor.pressNative("r", with: .control)
    try await editor.until("redo block insert") { book.text == "# T\n-alpha\n-bravo\n-charlie" }
    try editor.pressNative("i")
    try await editor.until("Insert mode") { book.vimMode == .insert }
    try editor.pressNative("[", with: .control)
    try await editor.until("Control-[ leaves Insert mode") { book.vimMode == .normal }
  }

  @MainActor func testVimSearchAndWriteUseTheEmbeddedEditor() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let key = Notebook.vimPreferenceKey
    let previous = UserDefaults.standard.object(forKey: key)
    defer { UserDefaults.standard.set(previous, forKey: key) }
    UserDefaults.standard.set(true, forKey: key)
    let book = Notebook(demo: true, store: { markdown, base in
      Document(id: base?.id ?? UUID(), title: Notebook.title(of: markdown), markdown: markdown, sha: "saved")
    })
    book.timing.idle = .seconds(60)
    let editor = try await EditorHarness("# T\nfirst\nfind this\nfind me", book: book)
    try await editor.until("Vim enabled on launch") { try await editor.count(".cm-vimMode") == 1 }
    editor.window.makeFirstResponder(editor.view)
    _ = try await editor.js("window.descartes.focus()")
    try editor.pressNative("/")
    try await editor.until("Vim search prompt focused") {
      try await editor.js("!!document.activeElement.closest('.cm-vim-panel')") as? Bool == true
    }
    try editor.pressNative("find\rndd")
    try await editor.until("repeat search and delete the next match") {
      book.text == "# T\nfirst\nfind this"
    }
    XCTAssertNil(book.base)
    try editor.pressNative(":")
    try await editor.until("Vim command prompt focused") {
      try await editor.js("!!document.activeElement.closest('.cm-vim-panel')") as? Bool == true
    }
    try editor.pressNative("w\r")
    try await editor.until(":w saved the note") { book.base?.markdown == "# T\nfirst\nfind this" }

    try await editor.press("i")
    try await editor.until("insert mode before switching") { book.vimMode == .insert }
    book.new()
    try await editor.until("new note starts in Normal mode") {
      book.vimMode == .normal && book.text == "# "
    }
  }

}

extension EditorBridgeTests {
  @MainActor func testImagesLoadOnlyThroughTheAssetPath() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    // A solid red 60×40 PNG.
    let png = try XCTUnwrap(
      Data(
        base64Encoded:
          "iVBORw0KGgoAAAANSUhEUgAAADwAAAAoCAIAAAAt2Q6oAAAATUlEQVR4nO3OAQkAMBDEsPNv+iejHRQiILvtO/ygtBg/KC3GD0qL8YPSYvygtBg/KC3GD0qL8YPSYvygtBg/KC3GD0qL8YPSYvygtNgDHypXKIKLo1cAAAAASUVORK5CYII="
      ))
    var requested: [String] = []
    let name = "11111111-1111-1111-1111-111111111111.png"
    let editor = try await EditorHarness("# T\n![画像](../assets/\(name))\n末尾") {
      requested.append($0)
      return png
    }
    try await editor.until("the image is decoded") {
      try await editor.js(
        "(() => { const i = document.querySelector('img.cm-note-image');"
          + " return !!i && i.complete && i.naturalWidth === 60 })()") as? Bool == true
    }
    XCTAssertEqual(requested, [name])
    // Anything other than the editor's own files and valid asset names is refused.
    let scheme = EditorScheme(root: EditorScheme.bundledRoot()!, images: { _ in Data() })
    XCTAssertNotNil(scheme.file(for: "/editor.html"))
    XCTAssertNil(scheme.file(for: "/../macos/Package.swift"))
    XCTAssertNil(scheme.file(for: "/assets/../../package.json"))
    XCTAssertNil(scheme.file(for: "/"))
    XCTAssertEqual(EditorScheme.mimeType("a.js"), "text/javascript; charset=utf-8")
    XCTAssertTrue(EditorScheme.policy.contains("connect-src 'none'"))
  }

  @MainActor func testShortcutsTypedInTheEditorRunOnce() async throws {
    try XCTSkipIf(EditorScheme.bundledRoot() == nil, "Run pnpm test:macos to build the editor.")
    let app = NSApplication.shared
    let previous = app.mainMenu
    let saved = UserDefaults.standard.object(forKey: "noteZoomTenths")
    let vimPreference = UserDefaults.standard.object(forKey: Notebook.vimPreferenceKey)
    defer {
      app.mainMenu = previous
      UserDefaults.standard.set(saved, forKey: "noteZoomTenths")
      UserDefaults.standard.set(vimPreference, forKey: Notebook.vimPreferenceKey)
    }
    UserDefaults.standard.removeObject(forKey: Notebook.vimPreferenceKey)
    let delegate = AppDelegate()
    delegate.buildMenus()
    // The menu and the page edit the same notebook, so a shortcut run by both would show.
    let editor = try await EditorHarness("# T\n牛乳", book: delegate.book)
    editor.window.makeFirstResponder(editor.view)
    _ = try await editor.js("window.descartes.focus(); window.descartes.select(4, 6)")
    /// What AppKit does in the key window: the focused view (the web page) first, then the
    /// app menu only if the page did not handle the key equivalent.
    func press(_ key: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags) throws {
      let event = try XCTUnwrap(
        NSEvent.keyEvent(
          with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
          windowNumber: editor.window.windowNumber, context: nil, characters: key,
          charactersIgnoringModifiers: key, isARepeat: false, keyCode: code))
      if !editor.window.performKeyEquivalent(with: event) {
        _ = app.mainMenu?.performKeyEquivalent(with: event)
      }
    }
    try press("b", 11, .command)
    try await editor.until("bold") { editor.book.text != "# T\n牛乳" }
    try await Task.sleep(for: .milliseconds(300))
    // Once: a second run (page and menu) would toggle the bold off again.
    XCTAssertEqual(editor.book.text, "# T\n**牛乳**")
    try press("z", 6, .command)
    try await editor.until("undone") { editor.book.text == "# T\n牛乳" }
    try await Task.sleep(for: .milliseconds(300))
    XCTAssertEqual(editor.book.text, "# T\n牛乳")
    // Keys the page does not use (zoom) still reach the app menu.
    let zoom = delegate.book.zoom
    try press("-", 27, .command)
    try await editor.until("zoom") { delegate.book.zoom == max(5, zoom - 1) }

    let viewMenu = try XCTUnwrap(app.mainMenu?.items.compactMap(\.submenu).first { $0.title == "View" })
    let toggle = try XCTUnwrap(viewMenu.items.first { $0.action == #selector(AppDelegate.toggleVim) })
    viewMenu.update()
    XCTAssertEqual(toggle.state, .off)
    XCTAssertTrue(app.sendAction(try XCTUnwrap(toggle.action), to: toggle.target, from: toggle))
    try await editor.until("Vim enabled by the View menu") { try await editor.count(".cm-vimMode") == 1 }
    viewMenu.update()
    XCTAssertEqual(toggle.state, .on)
    _ = try await editor.js("window.descartes.select(4, 6)")
    try press("b", 11, .command)
    try await editor.until("⌘B still formats a selection in Vim mode") { editor.book.text == "# T\n**牛乳**" }
  }

  @MainActor func testMenusRouteEditingCommandsToTheEditor() throws {
    let app = NSApplication.shared
    let previous = app.mainMenu
    let saved = UserDefaults.standard.object(forKey: "noteZoomTenths")
    defer {
      app.mainMenu = previous
      UserDefaults.standard.set(saved, forKey: "noteZoomTenths")
    }
    let delegate = AppDelegate()
    delegate.buildMenus()
    let menu = try XCTUnwrap(app.mainMenu)
    let items = menu.items.compactMap(\.submenu).flatMap(\.items)
    let commands = Dictionary(
      items.compactMap { item in
        (item.representedObject as? String).map {
          ($0, item.keyEquivalentModifierMask.rawValue.description + item.keyEquivalent)
        }
      }, uniquingKeysWith: { first, _ in first })
    for command in [
      "undo", "redo", "show", "next", "previous", "heading-prev", "heading-next", "task", "link",
      "code", "bold", "italic", "strike", "move-up", "move-down",
    ] {
      XCTAssertNotNil(commands[command], command)
    }
    // Zoom shortcuts still reach the app menu.
    delegate.book.zoom = 10
    for (symbol, base, shifted, code, expected) in [
      ("+", "=", true, 24, 11), ("=", "=", false, 24, 12),
      ("-", "-", false, 27, 11), ("0", "0", false, 29, 10),
    ] {
      let event = try XCTUnwrap(
        NSEvent.keyEvent(
          with: .keyDown, location: .zero,
          modifierFlags: shifted ? [.command, .shift] : [.command], timestamp: 0, windowNumber: 0,
          context: nil, characters: symbol, charactersIgnoringModifiers: shifted ? symbol : base,
          isARepeat: false, keyCode: UInt16(code)))
      XCTAssertTrue(menu.performKeyEquivalent(with: event))
      XCTAssertEqual(delegate.book.zoom, expected)
    }
  }
}
