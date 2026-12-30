import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { client, shortcutHelp, titleOf } from "@descartes/shared";
import { FolderIcon, NoteFolderMenu, useFolders } from "./Folders";
import { NotePalette } from "./NotePalette";
import { NoteView } from "./NoteView";
import { EditToolbar } from "./EditToolbar";
import { useShortcuts } from "./useShortcuts";
import { useNoteSession } from "./useNoteSession";
import { imageLimits } from "./image-upload";

const defaultApi = client(location.origin);
export function App({
  api = defaultApi,
  initialId: requestedId,
}: {
  api?: ReturnType<typeof client>;
  /** A note to open; `null` starts a new one. Unset: ?doc=, or else the most recent note. */
  initialId?: string | null;
}) {
  const [picking, setPicking] = useState(false);
  const [moving, setMoving] = useState(false);
  const folders = useFolders(api, picking || moving);
  const {
    area,
    current,
    text,
    dirty,
    noteSession,
    busy,
    uploading,
    setUploading,
    error,
    dismissError,
    updateNote,
    save,
    switchTo: switchNote,
    noteFolder,
    moveNote,
    togglePin,
    deleteNote,
    uploadImage,
    currentPinned,
    palette,
  } = useNoteSession(api, requestedId, folders);
  const switchTo = (id?: string) =>
    switchNote(id, !id && folders.scope && folders.scope !== "root" ? folders.scope : undefined);
  const folderName = folders.state.folders.find((f) => f.id === noteFolder)?.name;
  const upload = useRef<HTMLInputElement>(null);
  const finder = useRef<HTMLInputElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(() => {
    const saved = Number(localStorage.getItem("noteZoomTenths"));
    return Number.isInteger(saved) && saved >= 5 && saved <= 20 ? saved : 10;
  });
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => localStorage.setItem("noteZoomTenths", String(zoom)), [zoom]);
  useShortcuts({
    busy,
    query,
    text,
    save,
    switchTo,
    togglePin,
    deleteNote,
    area,
    finder,
    help,
    updateNote,
    setPicking,
    setFinding,
    setZoom,
  });
  const closePalette = useCallback(() => {
    setPicking(false);
    requestAnimationFrame(() => area.current?.focus());
  }, []);
  const title = titleOf(text);
  useEffect(() => {
    document.title = title ? title + " — Descartes" : "Descartes";
  }, [title]);
  return (
    <>
      <header className="topbar">
        <button
          type="button"
          className="note-switcher"
          aria-label="ノート一覧"
          title="ノート一覧 (⌘P)"
          onClick={() => setPicking(true)}
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
            <path
              d="M2 3.5h12M2 8h12M2 12.5h8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <span className="note-title">
            {folderName && <small>{folderName} / </small>}
            {title || "新規ノート"}
          </span>
        </button>
        <div className="topbar-actions">
          {finding && (
            <input
              ref={finder}
              type="search"
              aria-label="本文検索"
              placeholder="本文を検索"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setFinding(false);
                  area.current?.focus();
                }
              }}
            />
          )}
          <button
            type="button"
            className="icon"
            aria-label="新規ノート"
            title="新規ノート (⌘N)"
            disabled={busy}
            onClick={() => switchTo()}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
              <path
                d="M8 3v10M3 8h10"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="icon"
            aria-label="画像を添付"
            title="画像を添付"
            disabled={busy}
            onClick={() => upload.current?.click()}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
              <rect
                x="2"
                y="3"
                width="12"
                height="10"
                rx="1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
              />
              <path
                d="M3.5 11.5l3-3 2 2 1.5-1.5 2.5 2.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <circle cx="10.5" cy="6" r="1" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className="icon"
            title="フォルダを変更"
            aria-label="フォルダを変更"
            aria-haspopup="dialog"
            aria-expanded={moving}
            disabled={busy}
            onClick={() => setMoving(true)}
          >
            <FolderIcon />
          </button>
          {current && (
            <button
              type="button"
              className={currentPinned ? "icon pinned" : "icon"}
              aria-label={currentPinned ? "ピン留めを解除" : "ノートをピン留め"}
              title={currentPinned ? "ピン留めを解除 (⌘⌥P)" : "ノートをピン留め (⌘⌥P)"}
              aria-pressed={currentPinned}
              aria-keyshortcuts="Meta+Alt+P"
              disabled={busy}
              onClick={togglePin}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
                <path
                  d="M6 2.5h4l.5 4 2 2v1H8.75V13.5L8 14.5l-.75-1V9.5H3.5v-1l2-2 .5-4Z"
                  fill={currentPinned ? "currentColor" : "none"}
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {current && (
            <button
              type="button"
              className="icon"
              aria-label="ノートを削除"
              title="ノートを削除 (⌘⇧D)"
              aria-keyshortcuts="Meta+Shift+D"
              disabled={busy || uploading}
              onClick={deleteNote}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16">
                <path
                  d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.6 9h6.8l.6-9M7 7v4m2-4v4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="icon"
            aria-label="ショートカット"
            title="ショートカット (⌘K)"
            onClick={() => help.current?.showModal()}
          >
            ?
          </button>
        </div>
        <input
          hidden
          ref={upload}
          type="file"
          accept={imageLimits.types.join(",")}
          multiple
          onChange={(e) => {
            area.current?.uploadImages([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </header>
      <main className="page">
        <div className="sheet" style={{ "--note-zoom": zoom / 10 } as CSSProperties}>
          <NoteView
            key={noteSession}
            ref={area}
            markdown={text}
            onChange={updateNote}
            uploadImage={uploadImage}
            onUploading={setUploading}
            readOnly={busy}
            // Only an untouched new note takes the caret, not text kept from a note deleted elsewhere.
            focusAt={!current && !busy && !dirty ? 2 : null}
          />
        </div>
      </main>
      <EditToolbar editor={area} disabled={busy} />
      {error && (
        <div className="toast" role="alert">
          <span>{error}</span>
          <button type="button" aria-label="閉じる" onClick={dismissError}>
            ×
          </button>
        </div>
      )}
      {moving && (
        <NoteFolderMenu
          controls={folders}
          current={noteFolder}
          move={moveNote}
          close={() => setMoving(false)}
        />
      )}
      <NotePalette
        {...palette}
        folders={folders}
        open={picking}
        onClose={closePalette}
        onSelect={switchTo}
      />
      <dialog ref={help} aria-label="ショートカット">
        <h2>ショートカット</h2>
        <ul>
          <li>
            <kbd>⌘⌥P</kbd> ノートをピン留め / 解除
          </li>
          <li>
            <kbd>⌘⇧D</kbd> ノートを削除（確認あり）
          </li>
          {shortcutHelp.map(([keys, label]) => (
            <li key={keys}>
              <kbd>{keys}</kbd> {label}
            </li>
          ))}
        </ul>
        <button type="button" onClick={() => help.current?.close()}>
          閉じる
        </button>
      </dialog>
    </>
  );
}
