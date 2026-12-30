import { useEffect, useRef, useState } from "react";
import { emptyFolders, messageOf, type client, type FolderChange } from "@descartes/shared";

export function useFolders(api: ReturnType<typeof client>, open: boolean) {
  const [state, setState] = useState(emptyFolders);
  const [loaded, setLoaded] = useState(false);
  const [scope, select] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const generation = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    if (!open || writing.current) return;
    const token = ++generation.current;
    setError("");
    void api
      .folders()
      .then((next) => {
        if (token !== generation.current) return;
        if (!Array.isArray(next?.folders) || !next.assignments)
          throw new Error("フォルダを読み込めませんでした。");
        setLoaded(true);
        setState(next);
        select((current) =>
          current === "root" || next.folders.some((f) => f.id === current) ? current : "",
        );
      })
      .catch((reason) => {
        if (token === generation.current) setError(messageOf(reason));
      });
  }, [api, open]);
  async function change(action: FolderChange) {
    if (writing.current) return false;
    writing.current = true;
    generation.current++;
    setSaving(true);
    setError("");
    try {
      const next = await api.changeFolder(action);
      setLoaded(true);
      setState(next);
      if (action.type === "create") select(next.folders.at(-1)!.id);
      if (action.type === "delete") select("");
      return true;
    } catch (reason) {
      setError(messageOf(reason));
      return false;
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }
  return { state, scope, select, change, saving, error, loaded };
}

export type FolderControls = ReturnType<typeof useFolders>;

export function FolderBar({ controls, focus }: { controls: FolderControls; focus: () => void }) {
  const { state, scope, select, change, saving } = controls;
  const target = state.folders.find((f) => f.id === scope);
  const [editing, edit] = useState<"rename" | "create">();
  const [name, setName] = useState("");
  function done() {
    edit(undefined);
    focus();
  }
  if (editing)
    return (
      <form
        className="folder-bar"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!name.trim() || saving) return;
          if (editing === "rename" && !target) return;
          if (
            await change(
              editing === "rename" && target
                ? { type: "rename", id: target.id, previous: target.name, name }
                : { type: "create", name },
            )
          )
            done();
        }}
      >
        <input
          autoFocus
          required
          maxLength={80}
          aria-label="フォルダ名"
          placeholder="フォルダ名"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              done();
            }
          }}
        />
        <button type="submit" disabled={!name.trim() || saving}>
          {editing === "create" ? "作成" : "変更"}
        </button>
        <button type="button" onClick={done} disabled={saving}>
          取消
        </button>
      </form>
    );
  return (
    <div className="folder-bar">
      <select
        aria-label="フォルダで絞り込む"
        value={scope}
        disabled={saving}
        onChange={(event) => {
          select(event.target.value);
          focus();
        }}
      >
        <option value="">すべて</option>
        <option value="root">メモ</option>
        {state.folders.map((folder) => (
          <option key={folder.id} value={folder.id}>
            {folder.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={saving}
        onClick={() => {
          setName("");
          edit("create");
        }}
      >
        ＋ フォルダ
      </button>
      {target && (
        <>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setName(target.name);
              edit("rename");
            }}
          >
            名前変更
          </button>
          <button
            type="button"
            disabled={saving}
            aria-label="フォルダを削除"
            onClick={() => {
              if (
                confirm(
                  "「" + target.name + "」を削除しますか？ 中のノートはすべて「メモ」に戻ります。",
                )
              )
                void change({ type: "delete", id: target.id, previous: target.name });
            }}
          >
            削除
          </button>
        </>
      )}
    </div>
  );
}
