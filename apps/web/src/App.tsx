import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { NotePalette, forgetNote, recentNotes, rememberNote } from "./NotePalette";
import { NoteView, type NoteViewHandle } from "./NoteView";
import { EditToolbar } from "./EditToolbar";
import { useAutosave, blank } from "./useAutosave";
import { useDocuments } from "./useDocuments";
import { usePrefetch } from "./usePrefetch";
import { useShortcuts } from "./useShortcuts";
import {
  clearDraft,
  draftKeyForNote,
  draftsForNote,
  newDraftKey,
  newDrafts,
  saveDraft,
  type LocalDraft,
} from "./draftCache";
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
  const {
    docs,
    loading: listing,
    error: listError,
    revision,
    upsert,
    setPinned,
    remove,
  } = useDocuments(api);
  const [current, setCurrent] = useState<Document | undefined>(cached),
    [text, setText] = useState(cached?.markdown ?? blank);
  const [draftKey, setDraftKey] = useState(() =>
    initialId ? draftKeyForNote(initialId) : newDraftKey(),
  );
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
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
  const offeredDrafts = useRef(new Set<string>());
  const dirty = text !== (current?.markdown ?? blank);
  useEffect(() => {
    if (!initialId) {
      const candidate = newDrafts()[0];
      if (candidate) considerDraft(candidate);
      return;
    }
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
        if (!controller.signal.aborted) {
          show(doc);
          considerDraftForNote(doc);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          const candidate = draftsForNote(initialId)[0];
          if (candidate) considerDraft(candidate, undefined, true);
          if (report) setError(messageOf(error));
        }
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
  const { flush, save, unsaved, startSession, pause, waitForSave } = useAutosave({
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
    onSaved: (doc, markdown, savedDraftKey) => {
      forget(doc.id);
      cacheNote(doc);
      if (draftKeyRef.current === savedDraftKey && latestText.current === markdown)
        clearDraft(savedDraftKey);
    },
    verifying: () => verified.current,
    draftKey,
    draftBase: current,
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
    const nextDraftKey = doc ? draftKeyForNote(doc.id) : newDraftKey();
    draftKeyRef.current = nextDraftKey;
    setDraftKey(nextDraftKey);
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
  function considerDraft(draft: LocalDraft, doc?: Document, asNew = false) {
    if (offeredDrafts.current.has(draft.key)) return;
    if (doc && draft.markdown === doc.markdown) {
      clearDraft(draft.key);
      return;
    }
    if (draft.markdown === latestText.current) return;
    offeredDrafts.current.add(draft.key);
    const stale = Boolean(doc && draft.base && draft.base.sha !== doc.sha);
    const answer = window.confirm(
      asNew
        ? "元のノートを取得できません。下書きを新規ノートとして復元しますか？"
        : stale
          ? "元のノートは別の場所で更新されています。下書きを新規ノートとして復元しますか？"
          : "このノートに未保存の下書きがあります。復元しますか？",
    );
    if (!answer) return;
    // Never attach a stale draft to a newer SHA: even an explicit save must not overwrite it.
    const base = asNew || stale ? undefined : doc;
    const nextKey = base ? draftKeyForNote(base.id) : newDraftKey();
    if (nextKey !== draft.key) {
      if (saveDraft(nextKey, draft.markdown, base)) clearDraft(draft.key);
    }
    draftKeyRef.current = nextKey;
    setDraftKey(nextKey);
    currentRef.current = base;
    setCurrent(base);
    latestText.current = draft.markdown;
    setText(draft.markdown);
    verified.current = undefined;
    startSession();
    setNoteSession(++shownSession.current);
    pause(
      stale || asNew
        ? "元のノートとは別に復元しました。⌘S で新規保存できます。"
        : "下書きを復元しました。⌘S で保存できます。",
    );
  }
  function considerDraftForNote(doc: Document) {
    const candidate = draftsForNote(doc.id)[0];
    if (candidate) considerDraft(candidate, doc);
  }
  function offerNewDraft() {
    const candidate = newDrafts().find((draft) => draft.key !== draftKeyRef.current);
    if (candidate) considerDraft(candidate);
  }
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
          if (doc.sha === shown.sha) {
            if (unedited()) considerDraftForNote(doc);
            return;
          }
          if (!(await settle()) || currentRef.current?.sha !== shown.sha) return;
          // Unedited: show the newer version in a new session, so undo cannot return to the old one.
          if (unedited()) {
            show(doc);
            considerDraftForNote(doc);
          }
          // Edited: keep the text on its cached base, so saving it would conflict; say so now.
          else pause(outdatedCopy);
        },
        async (error) => {
          if (!isMissing(error)) {
            if (session === shownSession.current && unedited()) considerDraftForNote(shown);
            return;
          }
          forgetDeleted(shown.id);
          if (session !== shownSession.current || !(await settle())) return;
          if (unedited()) {
            const candidate = draftsForNote(shown.id).find(
              (draft) => draft.markdown !== shown.markdown,
            );
            select(undefined);
            if (candidate) considerDraft(candidate, undefined, true);
            if (report) setError(messageOf(error));
            return;
          }
          // Never drop typed text: it stays open as a new note.
          const nextDraftKey = newDraftKey();
          clearDraft(draftKeyRef.current);
          saveDraft(nextDraftKey, latestText.current);
          draftKeyRef.current = nextDraftKey;
          setDraftKey(nextDraftKey);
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
        const leavingKey = draftKeyRef.current;
        const copy = id ? cachedNote(id) : undefined;
        if (copy) {
          clearDraft(leavingKey);
          select(copy);
          revalidate(copy, load(copy.id), true);
          return;
        }
        if (id) {
          const fresh = await fetched(load(id), id);
          clearDraft(leavingKey);
          select(fresh);
          considerDraftForNote(fresh);
        } else {
          clearDraft(leavingKey);
          select();
          offerNewDraft();
        }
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
  const currentPinned = useMemo(
    () => Boolean(current && (docs.find((doc) => doc.id === current.id)?.pinned ?? current.pinned)),
    [current, docs],
  );
  function togglePin() {
    const doc = currentRef.current;
    if (!doc) return;
    const next = !(docs.find((item) => item.id === doc.id)?.pinned ?? Boolean(doc.pinned));
    void run(async () => {
      const result = await api.pin(doc.id, next);
      setPinned(doc.id, result.pinned, doc.title);
      if (currentRef.current?.id === doc.id) {
        const updated: Document = { ...currentRef.current };
        if (result.pinned) updated.pinned = true;
        else delete updated.pinned;
        currentRef.current = updated;
        setCurrent(updated);
      }
    });
  }
  function deleteNote() {
    const doc = currentRef.current;
    if (!doc || area.current?.uploading) return;
    void run(async () => {
      const warning = unsaved() ? "\n保存されていない変更も破棄されます。" : "";
      if (!confirm(`「${doc.title}」を削除しますか？${warning}`)) return;
      const session = shownSession.current;
      // Wait for a save already in flight, but do not write a draft we are about to discard.
      await waitForSave();
      if (session !== shownSession.current || currentRef.current?.id !== doc.id) return;
      const target = currentRef.current;
      await api.remove(target);
      forget(doc.id);
      clearDraft(draftKeyRef.current);
      forgetDeleted(doc.id);
      remove(doc.id);
      select();
    });
  }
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
    togglePin,
    deleteNote,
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
