import { memoFolder, uuid, type Folders, type FolderChange } from "@descartes/shared";
import { fail } from "./repository.ts";

const validId = new RegExp("^" + uuid + "$");
const isId = (id: unknown): id is string => typeof id === "string" && validId.test(id);
const isName = (name: unknown): name is string =>
  typeof name === "string" &&
  name.length > 0 &&
  name.length <= 80 &&
  name === name.trim() &&
  !["すべて", memoFolder.name].includes(name) &&
  !/[/\\\p{Cc}]/u.test(name);
const key = (name: string) => name.normalize("NFC").toLowerCase();

export function folderScope(value: unknown) {
  if (value === undefined || value === "root" || isId(value)) return value;
  return fail(400, "フォルダの指定が正しくありません。");
}

export function folderChange(raw: unknown): FolderChange {
  if (raw && typeof raw === "object" && "type" in raw) {
    const { type } = raw;
    const name = "name" in raw && typeof raw.name === "string" ? raw.name.trim() : "";
    if (type === "create" && (name === memoFolder.name || isName(name))) return { type, name };
    if (
      "id" in raw &&
      (isId(raw.id) || (type === "delete" && raw.id === memoFolder.id)) &&
      "previous" in raw &&
      typeof raw.previous === "string"
    ) {
      const { id, previous } = raw;
      if (type === "rename" && isName(name)) return { type, id, name, previous };
      if (type === "delete") return { type, id, previous };
      if (type === "move" && "folder" in raw) {
        const folder = folderScope(raw.folder);
        if (folder && folderScope(previous)) return { type, id, folder, previous };
      }
    }
  }
  return fail(
    400,
    "フォルダの指定を確認してください。名前は80文字以内で「すべて」や区切り文字は使えません。「メモ」は未分類のノート用です。",
  );
}

// Reject a malformed file rather than replacing the user's existing assignments.
export function parseFolders(text: string): Folders {
  const invalid = () => fail(502, "docs/folders.json の形式が正しくありません。");
  let state: Folders;
  try {
    state = JSON.parse(text);
  } catch {
    return invalid();
  }
  if (
    !Array.isArray(state?.folders) ||
    (state.memoHidden !== undefined && typeof state.memoHidden !== "boolean") ||
    !state.assignments ||
    typeof state.assignments !== "object" ||
    Array.isArray(state.assignments)
  )
    return invalid();
  const ids = new Set<string>(),
    names = new Set<string>();
  for (const entry of state.folders) {
    if (!isId(entry?.id) || !isName(entry.name) || ids.has(entry.id) || names.has(key(entry.name)))
      return invalid();
    ids.add(entry.id);
    names.add(key(entry.name));
  }
  for (const [id, folder] of Object.entries(state.assignments))
    if (!isId(id) || !ids.has(folder)) return invalid();
  return state;
}

export function applyFolderChange(state: Folders, change: FolderChange) {
  const { folders, assignments } = state;
  const conflict = () => fail(409, "フォルダが変更されました。一覧を開き直してください。");
  // メモ is a view of unassigned notes. Removing or restoring it never moves a note.
  if (change.type === "delete" && change.id === memoFolder.id) {
    if (state.memoHidden || change.previous !== memoFolder.name) return conflict();
    state.memoHidden = true;
    return;
  }
  if (change.type === "create" && change.name === memoFolder.name) {
    if (!state.memoHidden) fail(400, "「メモ」はすでにあります。");
    delete state.memoHidden;
    return;
  }
  if (change.type === "move") {
    const { id, folder, previous } = change;
    if ((assignments[id] ?? "root") !== previous) return conflict();
    if (folder === "root") delete assignments[id];
    else if (folders.some((f) => f.id === folder)) assignments[id] = folder;
    else return conflict();
    return;
  }
  if (
    change.type !== "delete" &&
    folders.some(
      (f) => key(f.name) === key(change.name) && (change.type === "create" || f.id !== change.id),
    )
  )
    fail(409, "同じ名前のフォルダがあります。");
  if (change.type === "create") {
    folders.push({ id: crypto.randomUUID(), name: change.name });
    return;
  }
  const target = folders.find((f) => f.id === change.id);
  if (!target || target.name !== change.previous) return conflict();
  if (change.type === "rename") target.name = change.name;
  else {
    state.folders = folders.filter((f) => f !== target);
    for (const [id, folder] of Object.entries(assignments))
      if (folder === target.id) delete assignments[id];
  }
}
