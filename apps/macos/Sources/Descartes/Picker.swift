import AppKit
import SwiftUI

private final class PickerSearchFieldCell: NSSearchFieldCell {
  override func searchTextRect(forBounds bounds: NSRect) -> NSRect {
    let rect = super.searchTextRect(forBounds: bounds)
    // drawingRect already delegates here; don't apply a second inset there.
    // Use AppKit's actual button geometry, including the standard clear button.
    let leading =
      searchButtonCell == nil
      ? rect.minX
      : max(rect.minX, searchButtonRect(forBounds: bounds).maxX)
    let trailing =
      cancelButtonCell == nil
      ? rect.maxX
      : min(rect.maxX, cancelButtonRect(forBounds: bounds).minX)
    let x = min(bounds.maxX, max(bounds.minX, leading))
    return NSRect(x: x, y: rect.minY, width: max(0, trailing - x), height: rect.height)
  }

  override func draw(withFrame cellFrame: NSRect, in controlView: NSView) {
    // Keep native bordered text/editor layout, but let SwiftUI provide the chrome.
    drawInterior(withFrame: cellFrame, in: controlView)
  }
}

private final class PickerSearchField: NSSearchField {
  override class var cellClass: AnyClass? {
    get { PickerSearchFieldCell.self }
    set {}
  }
}

// Handle arrows in the field editor without intercepting IME candidate selection.
struct SearchInput: NSViewRepresentable {
  @Binding var query: String
  var move: (Int) -> Void
  var moveFolder: (Int) -> Void
  var open: () -> Void
  var cancel: () -> Void
  func makeCoordinator() -> Coordinator { Coordinator(self) }
  static func makeField() -> NSSearchField {
    let field = PickerSearchField()
    // Borderless AppKit cells bypass drawingRect when placing the field editor.
    field.isBordered = true
    field.bezelStyle = .roundedBezel
    field.drawsBackground = false
    field.focusRingType = .none
    field.font = .systemFont(ofSize: 17)
    field.textColor = Theme.text
    field.placeholderString = "タイトルで検索"
    field.setAccessibilityLabel("タイトルで検索")
    return field
  }
  func makeNSView(context: Context) -> NSSearchField {
    let field = Self.makeField()
    field.delegate = context.coordinator
    DispatchQueue.main.async { field.window?.makeFirstResponder(field) }
    return field
  }
  func updateNSView(_ field: NSSearchField, context: Context) {
    context.coordinator.parent = self
    if field.stringValue != query { field.stringValue = query }
  }
  final class Coordinator: NSObject, NSSearchFieldDelegate {
    var parent: SearchInput
    init(_ parent: SearchInput) { self.parent = parent }
    func controlTextDidChange(_ notification: Notification) {
      if let field = notification.object as? NSSearchField { parent.query = field.stringValue }
    }
    func control(_ control: NSControl, textView: NSTextView, doCommandBy command: Selector) -> Bool
    {
      guard !textView.hasMarkedText() else { return false }
      switch command {
      case #selector(NSResponder.moveLeft(_:)), #selector(NSResponder.moveRight(_:)):
        let left = command == #selector(NSResponder.moveLeft(_:))
        let range = textView.selectedRange()
        guard range.length == 0, range.location == (left ? 0 : textView.string.utf16.count)
        else { return false }
        parent.moveFolder(left ? -1 : 1)
      case #selector(NSResponder.moveDown(_:)): parent.move(1)
      case #selector(NSResponder.moveUp(_:)): parent.move(-1)
      case #selector(NSResponder.insertNewline(_:)): parent.open()
      case #selector(NSResponder.cancelOperation(_:)): parent.cancel()
      default: return false
      }
      return true
    }
  }
}

struct PickerSheet: View {
  @ObservedObject var book: Notebook
  @ObservedObject var folders: FolderLibrary
  @State private var selection: UUID?
  @State private var results = [Summary]()
  @State private var searching = false
  @State private var searchError = ""
  init(book: Notebook) {
    self.book = book
    folders = book.folders
  }
  private var searchText: String {
    book.searchBodies ? book.query.trimmingCharacters(in: .whitespacesAndNewlines) : ""
  }
  var rows: [Summary] {
    let source = searchText.isEmpty ? book.items : results
    let scoped =
      book.folderScope.isEmpty
      ? source : source.filter { folders.state.includes($0.id, in: book.folderScope) }
    return !searchText.isEmpty || book.query.isEmpty ? scoped : Self.filter(scoped, query: book.query)
  }
  static func filter(_ items: [Summary], query: String) -> [Summary] {
    // The title list is already alphabetized. A stable partition preserves that order
    // without repeating localized comparisons for every key and selection change.
    var pins: [Summary] = []
    var others: [Summary] = []
    for item in items where query.isEmpty || item.title.localizedCaseInsensitiveContains(query) {
      if item.pinned { pins.append(item) } else { others.append(item) }
    }
    return pins + others
  }
  func current(in list: [Summary]) -> UUID? {
    if let selection, list.contains(where: { $0.id == selection }) { return selection }
    return list.first?.id
  }
  func step(_ offset: Int, in list: [Summary]) {
    guard !list.isEmpty else { return }
    let index = list.firstIndex(where: { $0.id == selection }) ?? 0
    selection = list[min(list.count - 1, max(0, index + offset))].id
  }
  func stepFolder(_ offset: Int) {
    let filters = folders.state.filters
    guard !folders.saving, let index = filters.firstIndex(where: { $0.id == book.folderScope })
    else { return }
    book.folderScope = filters[(index + offset + filters.count) % filters.count].id
  }
  var body: some View {
    let rows = self.rows
    let current = self.current(in: rows)
    return VStack(alignment: .leading, spacing: 12) {
      Text("文書を開く").font(.headline).foregroundStyle(Color(nsColor: Theme.text))
      HStack {
        SearchInput(
          query: $book.query, move: { step($0, in: rows) }, moveFolder: stepFolder,
          open: { if let id = self.current(in: rows) { book.open(id) } },
          cancel: { book.picking = false }
        )
        .frame(height: 30).padding(6).background(
          Color(nsColor: Theme.code).opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        Button {
          book.searchBodies.toggle()
        } label: {
          Label("本文も検索", systemImage: book.searchBodies ? "checkmark.square.fill" : "square")
        }
        .buttonStyle(.plain).font(.callout).fixedSize()
        .foregroundStyle(Color(nsColor: book.searchBodies ? Theme.accent : Theme.muted))
        .accessibilityAddTraits(book.searchBodies ? .isSelected : [])
      }
      FolderBar(book: book, library: folders)
      if !searchError.isEmpty { Text(searchError).font(.caption).foregroundStyle(.red) }
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 3) {
            ForEach(rows) { row in
              Button {
                book.open(row.id)
              } label: {
                HStack {
                  Image(systemName: row.pinned ? "pin.fill" : "doc.text")
                    .foregroundStyle(
                      row.pinned ? Color(nsColor: Theme.accent) : Color(nsColor: Theme.text))
                  Text(row.title).lineLimit(1)
                  Spacer()
                  if row.id == current {
                    Image(systemName: "return").foregroundStyle(Color(nsColor: Theme.accent))
                  }
                }.padding(9).contentShape(Rectangle())
              }
              .buttonStyle(.plain).background(
                row.id == current ? Color(nsColor: Theme.accent).opacity(0.13) : .clear,
                in: RoundedRectangle(cornerRadius: 7)
              ).contextMenu {
                Button(row.pinned ? "ピン留めを解除" : "ピン留め") {
                  book.setPinned(row.id, pinned: !row.pinned)
                }.disabled(book.pinning)
              }.id(row.id)
            }
            if rows.isEmpty && !book.busy && !book.refreshing && !searching {
              Text("該当する文書はありません").font(.callout).foregroundStyle(.secondary).padding()
            }
          }
        }.onChange(of: current) { _, id in if let id { proxy.scrollTo(id) } }
      }
      if !book.message.isEmpty { Text(book.message).font(.caption) }
      HStack {
        Button { book.new() } label: { Label("新規ノート", systemImage: "plus") }
          .buttonStyle(.plain).foregroundStyle(Color(nsColor: Theme.accent))
          .keyboardShortcut("n").disabled(folders.saving)
        Text(
          searching || book.busy || book.refreshing && book.items.isEmpty ? "通信中…" : "← → フォルダ　↑ ↓ 選択　↩ 開く")
        Spacer()
        Button("Esc 閉じる") { book.picking = false }.buttonStyle(.plain).keyboardShortcut(
          .cancelAction)
      }
      .font(.caption).foregroundStyle(Color(nsColor: Theme.muted))
    }.padding(18).frame(width: 440, height: 410).foregroundStyle(Color(nsColor: Theme.text))
      .background(GlassSurface()).onChange(of: book.query) { selection = nil }
      .onChange(of: book.folderScope) { selection = nil }
      .task(id: [searchText, book.folderScope, folders.saving.description]) {
        results = []
        searchError = ""
        searching = !searchText.isEmpty
        guard searching else { return }
        do {
          try await Task.sleep(for: .milliseconds(200))
          let matches = try await API(demo: book.demo).search(searchText, scope: book.folderScope)
          try Task.checkCancellation()
          results = matches
        } catch {
          if Task.isCancelled { return }
          searchError = error.localizedDescription
        }
        searching = false
      }
  }
}
