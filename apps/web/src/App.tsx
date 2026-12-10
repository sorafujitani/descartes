import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { NotePalette, forgetNote, recentNotes, rememberNote } from "./NotePalette";
import { NoteView, type NoteViewHandle } from "./NoteView";
import { EditToolbar } from "./EditToolbar";
import { useAutosave, blank } from "./useAutosave";
import { useDocuments } from "./useDocuments";
import { usePrefetch } from "./usePrefetch";
import { useShortcuts } from "./useShortcuts";
import { cacheNote, cachedNote, uncacheNote } from "./noteCache";
import { imageLimits, prepareImage } from "./image-upload";
import {
  ApiError,
  attachTimeout,
  client,
  messageOf,
  shortcutHelp,
  titleOf,
  type Document,
  type Span,
} from "@descartes/shared";
export { autosaveTiming } from "./useAutosave";
const defaultId = new URLSearchParams(location.search).get("doc");
const defaultApi = client(location.origin);
const isMissing = (error: unknown) => error instanceof ApiError && error.status === 404;
/**
 * Switching notes or checking a device copy waits at most this long for images being uploaded.
 * Each upload gives up after `attachTimeout` anyway; this also bounds a batch or a stuck image.
 */
export const uploadWait = attachTimeout + 10_000;
const outdatedCopy =
  "このノートは別の場所で更新されています。入力した内容は残したまま自動保存を止めています。内容を控えてから開き直してください。";
/** A note deleted elsewhere is neither served from the device nor reopened at start. */
function forgetDeleted(id: string) {
  uncacheNote(id);
  forgetNote(id);
}
/** Every copy read from the server becomes the device copy. */
function fetched(doc: Promise<Document>, id: string) {
  return doc.then(
    (fresh) => {
      cacheNote(fresh);
      return fresh;
    },
    (error) => {
      if (isMissing(error)) forgetDeleted(id);
      throw error;
    },
  );
}
export function App({
  api = defaultApi,
  initialId: requestedId,
}: {
  api?: ReturnType<typeof client>;
  /** A note to open; `null` starts a new one. Unset: ?doc=, or else the most recent note. */
  initialId?: string | null;
}) {
  const [initialId] = useState(() =>
    requestedId !== undefined ? requestedId : (defaultId ?? recentNotes()[0] ?? null),
  );
  const [cached] = useState(() => (initialId ? cachedNote(initialId) : undefined));
  const { docs, loading: listing, error: listError, revision, upsert } = useDocuments(api);
  const [current, setCurrent] = useState<Document | undefined>(cached),
    [text, setText] = useState(cached?.markdown ?? blank);
  const [busy, setBusy] = useState(Boolean(initialId && !cached)),
    [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const operation = useRef(Boolean(initialId && !cached));
  const latestText = useRef(text);
  latestText.current = text;
  const currentRef = useRef(current);
  currentRef.current = current;
  const upload = useRef<HTMLInputElement>(null);
  const area = useRef<NoteViewHandle>(null);
  const [noteSession, setNoteSession] = useState(0);
  /** The shown note's session, for responses that arrive after another note may be shown. */
  const shownSession = useRef(0);
  /** Pending while the note shown from the device cache is checked against the server. */
  const verified = useRef<Promise<void>>(undefined);
  const finder = useRef<HTMLInputElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const pending = useRef<Span | null>(null);
  const [zoom, setZoom] = useState(() => {
    const saved = Number(localStorage.getItem("noteZoomTenths"));
    return Number.isInteger(saved) && saved >= 5 && saved <= 20 ? saved : 10;
  });
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const dirty = text !== (current?.markdown ?? blank);
  useEffect(() => {
    if (!initialId) return;
    // A remembered note that was deleted elsewhere just leaves a new note open.
    const report = initialId === (requestedId ?? defaultId);
    if (cached) {
      rememberNote(cached.id);
      revalidate(cached, api.get(cached.id), report);
      return;
    }
    const controller = new AbortController();
    void fetched(api.get(initialId, controller.signal), initialId)
      .then((doc) => {
        if (!controller.signal.aborted) show(doc);
      })
      .catch((error) => {
        if (!controller.signal.aborted && report) setError(messageOf(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          operation.current = false;
          setBusy(false);
        }
      });
    return () => controller.abort();
  }, []);
  const { prefetch, load, forget } = usePrefetch(api, currentRef);
  const { flush, save, unsaved, startSession, pause } = useAutosave({
    api,
    upsert,
    text,
    dirty,
    uploading,
    latestText,
    currentRef,
    operation,
    setCurrent,
    setError,
    onSaved: (doc) => {
      forget(doc.id);
      cacheNote(doc);
    },
    verifying: () => verified.current,
  });
  /** Blocking operations (loading, switching). Saves and uploads run separately and never block typing. */
  const run = useCallback(async (fn: () => Promise<void>) => {
    if (operation.current) return false;
    operation.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
      return true;
    } catch (error) {
      setError(messageOf(error));
      return false;
    } finally {
      operation.current = false;
      setBusy(false);
    }
  }, []);
  /** Shows a document in a new session: a new editor and undo history, and no late responses. */
  const show = useCallback((doc?: Document) => {
    currentRef.current = doc;
    if (doc) rememberNote(doc.id);
    latestText.current = doc?.markdown ?? blank;
    verified.current = undefined;
    startSession();
    setNoteSession(++shownSession.current);
    setCurrent(doc);
    setText(doc?.markdown ?? blank);
  }, []);
  const select = useCallback((doc?: Document) => {
    show(doc);
    try {
      const url = new URL(location.href);
      if (doc) url.searchParams.set("doc", doc.id);
      else url.searchParams.delete("doc");
      history.replaceState(null, "", url);
    } catch {
      /* location.href is always a valid URL in a browser. */
    }
  }, []);
  /**
   * Checks a note shown from the device cache. Saves wait briefly for the answer, so they are
   * rarely based on an unconfirmed SHA; a save for a page being left, or one after a slow or failed
   * check, uses the cached SHA, which the server still checks. Answers for a note that is no longer
   * shown change nothing on screen.
   */
  function revalidate(shown: Document, fresh: Promise<Document>, report: boolean) {
    const session = shownSession.current;
    // An image still being uploaded counts as an edit: replacing the editor would drop it.
    const unedited = () => latestText.current === shown.markdown && !area.current?.uploading;
    /** An image being uploaded into unedited text decides the case: wait for it, but not forever. */
    const settle = async () => {
      if (latestText.current === shown.markdown) await uploadsSettled();
      return session === shownSession.current;
    };
    const done: Promise<void> = fresh
      .then(
        async (doc) => {
          // A late answer may predate a later save of this note; only the shown note's is current.
          if (session !== shownSession.current) return;
          // A save acknowledged first is newer than this answer, on screen and on the device.
          if (currentRef.current?.sha !== shown.sha) return;
          cacheNote(doc);
          if (doc.sha === shown.sha) return;
          if (!(await settle()) || currentRef.current?.sha !== shown.sha) return;
          // Unedited: show the newer version in a new session, so undo cannot return to the old one.
          if (unedited()) show(doc);
          // Edited: keep the text on its cached base, so saving it would conflict; say so now.
          else pause(outdatedCopy);
        },
        async (error) => {
          if (!isMissing(error)) return;
          forgetDeleted(shown.id);
          if (session !== shownSession.current || !(await settle())) return;
          if (unedited()) {
            select(undefined);
            if (report) setError(messageOf(error));
            return;
          }
          // Never drop typed text: it stays open as a new note.
          currentRef.current = undefined;
          setCurrent(undefined);
          setError(messageOf(error));
        },
      )
      .finally(() => {
        if (verified.current === done) verified.current = undefined;
      });
    verified.current = done;
  }
  /** Resolves once the editor's images being uploaded are inserted, or after `uploadWait`. */
  function uploadsSettled() {
    const editor = area.current;
    if (!editor?.uploading) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, uploadWait);
    });
    return Promise.race([editor.uploaded(), late]).finally(() => clearTimeout(timer));
  }
  const switchTo = useCallback(
    (id?: string) => {
      if (operation.current) return;
      void run(async () => {
        // Images being uploaded are inserted first. Then save before leaving; ask only when the
        // latest text could not be saved, or an image is still not uploaded after the wait.
        await uploadsSettled();
        await flush();
        if (
          (unsaved() || area.current?.uploading) &&
          !confirm("保存できなかった変更を破棄しますか？")
        )
          return;
        const copy = id ? cachedNote(id) : undefined;
        if (copy) {
          select(copy);
          revalidate(copy, load(copy.id), true);
          return;
        }
        select(id ? await fetched(load(id), id) : undefined);
      });
    },
    [run, select],
  );
  /** Uploads one image for the editor, which inserts it; failures are shown here. */
  const uploadImage = useCallback(
    async (file: File) => {
      try {
        if (file.type && !imageLimits.types.includes(file.type))
          throw new Error("PNG、JPEG、WebPの画像を選んでください。");
        const image = await prepareImage(file);
        if (image.size > imageLimits.bytes) throw new Error("画像は4 MiB以下にしてください。");
        return (await api.attach(image)).path;
      } catch (error) {
        setError(
          error instanceof DOMException && error.name === "TimeoutError"
            ? "画像のアップロードに時間がかかりすぎたため中止しました。"
            : messageOf(error),
        );
        throw error;
      }
    },
    [api],
  );
  function updateNote(next: string, persist = false) {
    latestText.current = next;
    setText(next);
    if (!persist) return;
    void flush();
  }
  useEffect(() => localStorage.setItem("noteZoomTenths", String(zoom)), [zoom]);
  useShortcuts({
    busy,
    query,
    text,
    save,
    switchTo,
    area,
    finder,
    help,
    pending,
    latestText,
    setText,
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
          <span className="note-title">{title || "新規ノート"}</span>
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
          <button type="button" aria-label="閉じる" onClick={() => setError("")}>
            ×
          </button>
        </div>
      )}
      <NotePalette
        api={api}
        docs={docs}
        currentId={current?.id}
        open={picking}
        loading={listing}
        error={listError}
        revision={revision}
        onClose={closePalette}
        onSelect={switchTo}
        onPreview={prefetch}
      />
      <dialog ref={help} aria-label="ショートカット">
        <h2>ショートカット</h2>
        <ul>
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
