import SwiftUI

struct Folder: Codable, Equatable, Identifiable {
  let id: String
  let name: String
}

struct FolderState: Codable, Equatable {
  var folders = [Folder]()
  var assignments = [String: String]()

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
        if action.type == "create", let folder = state.folders.last {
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
  private var selected: Folder? { library.state.folders.first { $0.id == book.folderScope } }

  var body: some View {
    HStack(spacing: 8) {
      if let editing {
        TextField("フォルダ名", text: $name).focused($naming)
          .onSubmit { submit(editing) }.onAppear { naming = true }
        Button(editing.type == "create" ? "作成" : "変更") { submit(editing) }
          .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        Button("取消") { self.editing = nil }
      } else {
        Picker("フォルダ", selection: $book.folderScope) {
          Text("すべて").tag("")
          Text("メモ").tag("root")
          ForEach(library.state.folders) { Text($0.name).tag($0.id) }
        }.labelsHidden().frame(maxWidth: .infinity)
        Button("＋ フォルダ") {
          name = ""
          editing = FolderChange(type: "create")
        }
        .help("フォルダを新規作成")
        if let selected {
          Menu {
            Button("名前変更…") {
              name = selected.name
              editing = FolderChange(type: "rename", id: selected.id, previous: selected.name)
            }
            Button("フォルダを削除…", role: .destructive) { deleting = true }
          } label: {
            Image(systemName: "ellipsis.circle")
          }
          .menuStyle(.borderlessButton).fixedSize()
          .accessibilityLabel("フォルダを管理")
          .alert("「\(selected.name)」を削除しますか？", isPresented: $deleting) {
            Button("削除", role: .destructive) {
              library.change(
                FolderChange(type: "delete", id: selected.id, previous: selected.name), for: book)
            }
            Button("キャンセル", role: .cancel) {}
          } message: {
            Text("中のノートはすべて「メモ」に戻ります。")
          }
        }
      }
    }
    .disabled(library.saving)
    .task {
      await library.refresh()
      reconcileScope()
    }
    .onChange(of: library.state.folders) { _, _ in reconcileScope() }
    if !library.error.isEmpty {
      Text(library.error).foregroundStyle(.red).font(.caption)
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
