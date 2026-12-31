import { useEffect, useRef, useState } from "react";
import {
  emptyFolders,
  memoFolder,
  messageOf,
  type client,
  type FolderChange,
  type Folders,
} from "@descartes/shared";

const all = { id: "", name: "すべて" };
function folderFilters(state: Folders) {
  return state.memoHidden ? [all, ...state.folders] : [all, memoFolder, ...state.folders];
}

export function useFolders(api: ReturnType<typeof client>, open: boolean) {
  const [state, setState] = useState(emptyFolders);
  const [loaded, setLoaded] = useState(false);
  const [scope, select] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const generation = useRef(0);
  const writing = useRef(false);
  function sync(next: Folders, createdName?: string) {
    const options = folderFilters(next);
    setLoaded(true);
    setState(next);
    select((current) => {
      if (createdName) return options.find((f) => f.name === createdName)?.id ?? "";
      return options.some((f) => f.id === current) ? current : "";
    });
  }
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
        sync(next);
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
      sync(next, action.type === "create" ? action.name.trim() : undefined);
      return true;
    } catch (reason) {
      setError(messageOf(reason));
      return false;
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }
  const destinations = [
    state.memoHidden ? { id: memoFolder.id, name: "フォルダなし" } : memoFolder,
    ...state.folders,
  ];
  const filters = loaded ? folderFilters(state) : [all];
  function step(offset: number) {
    if (saving) return;
    select((current) => {
      const index = filters.findIndex((folder) => folder.id === current);
      return filters[(index + offset + filters.length) % filters.length]!.id;
    });
  }
  function created(id: string, folder: string) {
    generation.current++;
    setState((prev) => ({ ...prev, assignments: { ...prev.assignments, [id]: folder } }));
  }
  return {
    state,
    scope,
    select,
    change,
    saving,
    error,
    loaded,
    destinations,
    filters,
    step,
    created,
  };
}

export type FolderControls = ReturnType<typeof useFolders>;

export function FolderBar({ controls, focus }: { controls: FolderControls; focus: () => void }) {
  const { state, scope, select, change, saving } = controls;
  const target = scope ? controls.filters.find((f) => f.id === scope) : undefined;
  const deleteMessage =
    state.memoHidden || scope === memoFolder.id
      ? "ノートは削除されず、「すべて」から開けます。"
      : "中のノートはすべて「メモ」に戻ります。";
  const [editing, edit] = useState<"rename" | "create">();
  const [name, setName] = useState("");
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [scope, editing]);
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
      <div className="folder-filters" role="group" aria-label="フォルダで絞り込む">
        {controls.filters.map(({ id, name }) => (
          <button
            type="button"
            key={id}
            ref={scope === id ? active : undefined}
            aria-pressed={scope === id}
            title={name}
            disabled={saving}
            onClick={() => {
              select(id);
              focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <button
        type="button"
        title="フォルダを新規作成"
        aria-label="フォルダを新規作成"
        disabled={saving}
        onClick={() => {
          setName("");
          edit("create");
        }}
      >
        <FolderIcon plus />
      </button>
      {target && target.id !== memoFolder.id && (
        <button
          type="button"
          disabled={saving}
          aria-label="名前変更"
          title="名前変更"
          onClick={() => {
            setName(target.name);
            edit("rename");
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          >
            <path d="m2 14 1-4 8.5-8.5 3 3L6 13zM9.5 3.5l3 3" />
          </svg>
        </button>
      )}
      {target && (
        <button
          type="button"
          disabled={saving}
          aria-label="フォルダを削除"
          title="フォルダを削除"
          onClick={() => {
            if (confirm("「" + target.name + "」を削除しますか？ " + deleteMessage))
              void change({ type: "delete", id: target.id, previous: target.name });
          }}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M2 4h12M6 4V2h4v2M4 4l.7 10h6.6L12 4M6.8 7v4M9.2 7v4" />
          </svg>
        </button>
      )}
    </div>
  );
}

export function FolderIcon({ plus = false }: { plus?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={
          plus
            ? "M14.5 9v3a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1H6l2 2h1"
            : "M1.5 4a1 1 0 0 1 1-1H6l2 2h5.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z"
        }
      />
      {plus && <path d="M13 2v5M10.5 4.5h5" />}
    </svg>
  );
}

export function NoteFolderMenu({
  controls,
  current,
  move,
  close,
}: {
  controls: FolderControls;
  current: string;
  move: (folder: string) => Promise<boolean>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal?.();
    return () => element.close?.();
  }, []);
  return (
    <dialog
      className="note-folders"
      ref={dialog}
      aria-label="フォルダを変更"
      onCancel={close}
      onClick={(event) => {
        if (event.target === dialog.current) close();
      }}
    >
      <div>
        <header>
          フォルダを変更
          <button type="button" aria-label="閉じる" onClick={close}>
            ×
          </button>
        </header>
        {controls.loaded
          ? controls.destinations.map(({ id, name }) => (
              <button
                key={id}
                type="button"
                disabled={controls.saving}
                aria-pressed={current === id}
                title={name}
                onClick={async () => {
                  if (id === current || (await move(id))) close();
                }}
              >
                <FolderIcon />
                <span>{name}</span>
                {current === id && <span aria-hidden="true">✓</span>}
              </button>
            ))
          : !controls.error && <small>読み込み中…</small>}
        {controls.error && <p role="alert">{controls.error}</p>}
      </div>
    </dialog>
  );
}
