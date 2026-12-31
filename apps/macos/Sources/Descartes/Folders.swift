import SwiftUI

struct Folder: Codable, Equatable, Identifiable {
  let id: String
  let name: String
  static let memo = Folder(id: "root", name: "メモ")
}

struct FolderState: Codable, Equatable {
  var folders = [Folder]()
  var assignments = [String: String]()
  var memoHidden: Bool?

  var visibleFolders: [Folder] { memoHidden == true ? folders : [.memo] + folders }

  var destinations: [Folder] {
    let unfiled = memoHidden == true ? Folder(id: Folder.memo.id, name: "フォルダなし") : .memo
    return [unfiled] + folders
  }

  func location(_ id: UUID) -> String { assignments[id.uuidString.lowercased()] ?? "root" }
  func includes(_ id: UUID, in scope: String) -> Bool {
    scope.isEmpty || location(id) == scope
  }
}

struct FolderChange: Encodable {
  let type: String
  var id: String? = nil
  var name: String? = nil
  var previous: String? = nil
  var folder: String? = nil
}

@MainActor final class FolderLibrary: ObservableObject {
  @Published private(set) var state = FolderState()
  @Published private(set) var saving = false
  @Published private(set) var loaded = false
  @Published var error = ""
  var filters: [Folder] { [Folder(id: "", name: "すべて")] + (loaded ? state.visibleFolders : []) }
  private let request: (FolderChange?) async throws -> FolderState
  private var version = 0

  init(demo: Bool, request: ((FolderChange?) async throws -> FolderState)? = nil) {
    self.request = request ?? { try await API(demo: demo).folders($0) }
  }

  func created(_ id: UUID, in folder: String) {
    version += 1
    state.assignments[id.uuidString.lowercased()] = folder
  }

  func refresh() async {
    guard !saving else { return }
    version += 1
    let token = version
    error = ""
    do {
      let fresh = try await request(nil)
      if token == version {
        state = fresh
        loaded = true
      }
    } catch {
      if token == version && !Task.isCancelled { self.error = error.localizedDescription }
    }
  }

  func change(_ action: FolderChange, for book: Notebook) {
    guard !saving else { return }
    version += 1
    saving = true
    error = ""
    Task {
      defer { saving = false }
      do {
        state = try await request(action)
        loaded = true
        book.reconcileFolders(state)
        if action.type == "move" { book.choosingFolder = false }
        if action.type == "create", let name = action.name?.trimmingCharacters(in: .whitespacesAndNewlines),
          let folder = state.visibleFolders.first(where: { $0.name == name })
        {
          book.query = ""
          book.folderScope = folder.id
        }
      } catch { self.error = error.localizedDescription }
    }
  }
}

struct FolderBar: View {
  @ObservedObject var book: Notebook
  @ObservedObject var library: FolderLibrary
  @State private var editing: FolderChange?
  @State private var name = ""
  @State private var deleting = false
  @FocusState private var naming: Bool
  private var selected: Folder? { library.state.visibleFolders.first { $0.id == book.folderScope } }

  var body: some View {
    HStack(spacing: 8) {
      if let editing {
        TextField("フォルダ名", text: $name).textFieldStyle(.plain).focused($naming)
          .padding(6).background(Color(nsColor: Theme.code), in: RoundedRectangle(cornerRadius: 6))
          .onSubmit { submit(editing) }.onAppear { naming = true }
        Button(editing.type == "create" ? "作成" : "変更") { submit(editing) }
          .foregroundStyle(Color(nsColor: Theme.accent))
          .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        Button("取消") { self.editing = nil }
      } else {
        filters
        Button {
          name = ""
          editing = FolderChange(type: "create")
        } label: {
          Image(systemName: "folder.badge.plus").frame(width: 26, height: 28).contentShape(Rectangle())
        }
        .help("フォルダを新規作成").accessibilityLabel("フォルダを新規作成")
        if let selected {
          Menu {
            if selected.id != Folder.memo.id {
              Button("名前変更…") {
                name = selected.name
                editing = FolderChange(type: "rename", id: selected.id, previous: selected.name)
              }
            }
            Button("フォルダを削除…", role: .destructive) { deleting = true }
          } label: {
            Image(systemName: "ellipsis.circle")
          }
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .accessibilityLabel("フォルダを管理")
          .alert("「\(selected.name)」を削除しますか？", isPresented: $deleting) {
            Button("削除", role: .destructive) {
              library.change(
                FolderChange(type: "delete", id: selected.id, previous: selected.name), for: book)
            }
            Button("キャンセル", role: .cancel) {}
          } message: {
            if selected.id == Folder.memo.id || library.state.memoHidden == true {
              Text("ノートは削除されず、「すべて」から開けます。")
            } else {
              Text("中のノートはすべて「メモ」に戻ります。")
            }
          }
        }
      }
    }
    .buttonStyle(.plain).foregroundStyle(Color(nsColor: Theme.text))
    .overlay(alignment: .bottom) { Color(nsColor: Theme.border).frame(height: 1) }
    .disabled(library.saving)
    .task {
      await library.refresh()
      reconcileScope()
    }
    .onChange(of: library.filters) { _, _ in reconcileScope() }
    if !library.error.isEmpty {
      Text(library.error).foregroundStyle(.red).font(.caption)
    }
  }

  private var filters: some View {
    ScrollViewReader { proxy in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 14) {
          ForEach(library.filters) { folder in
            let active = folder.id == book.folderScope
            Button {
              book.folderScope = folder.id
            } label: {
              Text(folder.name).lineLimit(1).frame(maxWidth: 160).padding(.horizontal, 2)
                .frame(height: 32).contentShape(Rectangle())
                .foregroundStyle(Color(nsColor: active ? Theme.accent : Theme.muted))
                .overlay(alignment: .bottom) {
                  if active { Color(nsColor: Theme.accent).frame(height: 3) }
                }
            }
            .help(folder.name).accessibilityAddTraits(active ? .isSelected : []).id(folder.id)
          }
        }
      }
      .onAppear { proxy.scrollTo(book.folderScope) }
      .onChange(of: book.folderScope) { _, scope in proxy.scrollTo(scope) }
    }
  }

  private func reconcileScope() {
    if library.loaded { book.reconcileFolders(library.state) }
  }

  private func submit(_ action: FolderChange) {
    guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    var next = action
    next.name = name
    library.change(next, for: book)
    editing = nil
  }
}

struct NoteFolderMenu: View {
  @ObservedObject var book: Notebook
  @ObservedObject var library: FolderLibrary
  @State private var hovered: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("フォルダを変更").font(.headline).padding(8)
      if library.loaded {
        let destinations = library.state.destinations
        ScrollView {
          VStack(spacing: 0) {
            ForEach(destinations) { folder in
              let current = folder.id == book.noteFolder
              Button {
                book.moveNote(to: folder.id)
              } label: {
                HStack {
                  Image(systemName: "folder")
                  Text(folder.name).lineLimit(1)
                  Spacer()
                  if current { Image(systemName: "checkmark") }
                }
                .padding(.horizontal, 8).frame(height: 32).contentShape(Rectangle())
                .foregroundStyle(Color(nsColor: current ? Theme.accent : Theme.text))
                .background(
                  Color(nsColor: Theme.accent).opacity(hovered == folder.id ? 0.12 : 0),
                  in: RoundedRectangle(cornerRadius: 6))
              }
              .help(folder.name).accessibilityAddTraits(current ? .isSelected : [])
              .onHover { hovered = $0 ? folder.id : nil }
            }
          }
        }
        .frame(height: CGFloat(min(8, destinations.count) * 32))
        .disabled(library.saving || book.busy || (book.base == nil && book.saving))
      } else if library.error.isEmpty {
        ProgressView().controlSize(.small).padding(8)
      }
      if !library.error.isEmpty {
        Text(library.error).foregroundStyle(.red).font(.caption).padding(8)
      }
    }
    .buttonStyle(.plain).padding(8).frame(width: 230, alignment: .leading)
    .foregroundStyle(Color(nsColor: Theme.text)).background(GlassSurface())
    .task { await library.refresh() }
  }
}
