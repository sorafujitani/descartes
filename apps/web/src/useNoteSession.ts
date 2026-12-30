import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { ApiError, attachTimeout, messageOf, type client, type Document } from "@descartes/shared";
import type { FolderControls } from "./Folders";
import type { NoteViewHandle } from "./NoteView";
import { forgetNote, recentNotes, rememberNote } from "./recentNotes";
import { useAutosave, blank, type NoteSnapshot } from "./useAutosave";
import { useDocuments } from "./useDocuments";
import { usePrefetch } from "./usePrefetch";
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

const defaultId = new URLSearchParams(location.search).get("doc");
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
function fetched(doc: Promise<Document>, id: string, signal?: AbortSignal) {
  return doc.then(
    (fresh) => {
      if (!signal?.aborted) cacheNote(fresh);
      return fresh;
    },
    (error) => {
      if (!signal?.aborted && isMissing(error)) forgetDeleted(id);
      throw error;
    },
  );
}

/** Owns the open note, from local recovery through server verification and saves. */
export function useNoteSession(
  api: ReturnType<typeof client>,
  requestedId: string | null | undefined,
  controls: FolderControls,
) {
  const folders = controls.loaded ? controls.state : undefined;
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
  const [note, setNote] = useState<NoteSnapshot>(() => ({
    session: 0,
    base: cached,
    text: cached?.markdown ?? blank,
    draftKey: initialId ? draftKeyForNote(initialId) : newDraftKey(),
  }));
  const { base: current, text, session: noteSession } = note;
  // An editor command can request a save in the same tick, before React renders the change.
  const latest = useRef(note);
  function publish(next: NoteSnapshot) {
    latest.current = next;
    setNote(next);
  }
  useEffect(() => {
    const draft = latest.current;
    if (
      folders &&
      !draft.base &&
      draft.folder &&
      !folders.folders.some((f) => f.id === draft.folder)
    ) {
      publish({ ...draft, folder: undefined });
    }
  }, [folders, note.folder]);
  const [busy, setBusy] = useState(Boolean(initialId && !cached)),
    [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const operation = useRef(Boolean(initialId && !cached));
  const area = useRef<NoteViewHandle>(null);
  /** Pending while the note shown from the device cache is checked against the server. */
  const verified = useRef<Promise<void>>(undefined);
  const offeredDrafts = useRef(new Set<string>());
  const dirty = text !== (current?.markdown ?? blank);
  const { prefetch, load, forget } = usePrefetch(api, current?.id);
  const { flush, save, unsaved, startSession, pause, waitForSave } = useAutosave({
    api,
    upsert,
    note,
    dirty,
    uploading,
    latest,
    operation,
    setCurrent: (base) => {
      const draft = latest.current;
      if (!draft.base && draft.folder) controls.created(base.id, draft.folder);
      publish({ ...draft, base, folder: undefined });
    },
    setError,
    onSaved: (doc, markdown, savedDraftKey) => {
      forget(doc.id);
      cacheNote(doc);
      if (latest.current.draftKey === savedDraftKey && latest.current.text === markdown)
        clearDraft(savedDraftKey);
    },
    verifying: () => verified.current,
  });
  const noteFolder = (current ? folders?.assignments[current.id] : note.folder) ?? "root";
  async function moveNote(folder: string) {
    // A first save can turn this draft into a stored note while the menu is open.
    if (!current) await waitForSave();
    const draft = latest.current;
    if (draft.session !== noteSession || operation.current) return false;
    if (draft.base)
      return controls.change({ type: "move", id: draft.base.id, folder, previous: noteFolder });
    publish({ ...draft, folder: folder === "root" ? undefined : folder });
    return true;
  }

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
  /** A new session also resets the editor's undo history and invalidates late responses. */
  function show(
    base?: Document,
    text = base?.markdown ?? blank,
    draftKey = base ? draftKeyForNote(base.id) : newDraftKey(),
    folder?: string,
  ) {
    if (base) rememberNote(base.id);
    verified.current = undefined;
    startSession();
    publish({ base, text, draftKey, folder, session: latest.current.session + 1 });
  }
  function select(doc?: Document, folder?: string) {
    show(doc, undefined, undefined, folder);
    try {
      const url = new URL(location.href);
      if (doc) url.searchParams.set("doc", doc.id);
      else url.searchParams.delete("doc");
      history.replaceState(null, "", url);
    } catch {
      /* location.href is always a valid URL in a browser. */
    }
  }
  function considerDraft(draft: LocalDraft, doc?: Document, asNew = false) {
    if (offeredDrafts.current.has(draft.key)) return;
    if (doc && draft.markdown === doc.markdown) {
      clearDraft(draft.key);
      return;
    }
    if (draft.markdown === latest.current.text) return;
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
      if (saveDraft(nextKey, draft.markdown, base, draft.folder)) clearDraft(draft.key);
    }
    show(base, draft.markdown, nextKey, draft.folder);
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
    const candidate = newDrafts().find((draft) => draft.key !== latest.current.draftKey);
    if (candidate) considerDraft(candidate);
  }
  /**
   * Checks a note shown from the device cache. Saves wait briefly for the answer, so they are
   * rarely based on an unconfirmed SHA; a save for a page being left, or one after a slow or failed
   * check, uses the cached SHA, which the server still checks. Answers for a note that is no longer
   * shown change nothing on screen.
   */
  function revalidate(
    shown: Document,
    fresh: Promise<Document>,
    report: boolean,
    signal?: AbortSignal,
  ) {
    const session = latest.current.session;
    // A later save or switch supersedes both successful responses and "not found" errors.
    const isCurrent = () =>
      !signal?.aborted &&
      latest.current.session === session &&
      latest.current.base?.sha === shown.sha;
    // An image still being uploaded counts as an edit: replacing the editor would drop it.
    const unedited = () => latest.current.text === shown.markdown && !area.current?.uploading;
    /** An image being uploaded into unedited text decides the case: wait for it, but not forever. */
    const settle = async () => {
      if (latest.current.text === shown.markdown) await uploadsSettled();
      return isCurrent();
    };
    const done: Promise<void> = fresh
      .then(
        async (doc) => {
          if (!isCurrent()) return;
          cacheNote(doc);
          if (doc.sha === shown.sha) {
            if (unedited()) considerDraftForNote(doc);
            return;
          }
          if (!(await settle())) return;
          // Unedited: show the newer version in a new session, so undo cannot return to the old one.
          if (unedited()) {
            show(doc);
            considerDraftForNote(doc);
          }
          // Edited: keep the text on its cached base, so saving it would conflict; say so now.
          else pause(outdatedCopy);
        },
        async (error) => {
          if (!isCurrent()) return;
          if (!isMissing(error)) {
            if (unedited()) considerDraftForNote(shown);
            return;
          }
          if (!(await settle())) return;
          forgetDeleted(shown.id);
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
          clearDraft(latest.current.draftKey);
          saveDraft(nextDraftKey, latest.current.text);
          publish({ ...latest.current, draftKey: nextDraftKey, base: undefined });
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
  function switchTo(id?: string, folder?: string) {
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
      const leavingKey = latest.current.draftKey;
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
        select(undefined, folder);
        offerNewDraft();
      }
    });
  }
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
    const doc = latest.current.base;
    if (!doc) return;
    const next = !(docs.find((item) => item.id === doc.id)?.pinned ?? Boolean(doc.pinned));
    void run(async () => {
      const result = await api.pin(doc.id, next);
      setPinned(doc.id, result.pinned, doc.title);
      if (latest.current.base?.id === doc.id) {
        const updated: Document = { ...latest.current.base };
        if (result.pinned) updated.pinned = true;
        else delete updated.pinned;
        publish({ ...latest.current, base: updated });
      }
    });
  }
  function deleteNote() {
    const doc = latest.current.base;
    if (!doc || area.current?.uploading) return;
    void run(async () => {
      const warning = unsaved() ? "\n保存されていない変更も破棄されます。" : "";
      if (!confirm(`「${doc.title}」を削除しますか？${warning}`)) return;
      const session = latest.current.session;
      // Wait for a save already in flight, but do not write a draft we are about to discard.
      await waitForSave();
      if (session !== latest.current.session || latest.current.base?.id !== doc.id) return;
      const target = latest.current.base;
      await api.remove(target);
      forget(doc.id);
      clearDraft(latest.current.draftKey);
      forgetDeleted(doc.id);
      remove(doc.id);
      select();
    });
  }
  function updateNote(next: string, persist = false) {
    publish({ ...latest.current, text: next });
    if (persist) void flush();
  }

  const openInitial = useEffectEvent((signal: AbortSignal) => {
    if (!initialId) {
      const candidate = newDrafts()[0];
      if (candidate) considerDraft(candidate);
      return;
    }
    // A remembered note that was deleted elsewhere just leaves a new note open.
    const report = initialId === (requestedId ?? defaultId);
    if (cached) {
      rememberNote(cached.id);
      revalidate(cached, api.get(cached.id, signal), report, signal);
      return;
    }
    void fetched(api.get(initialId, signal), initialId, signal)
      .then((doc) => {
        if (!signal.aborted) {
          show(doc);
          considerDraftForNote(doc);
        }
      })
      .catch((error) => {
        if (!signal.aborted) {
          const candidate = draftsForNote(initialId)[0];
          if (candidate) considerDraft(candidate, undefined, true);
          if (report) setError(messageOf(error));
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          operation.current = false;
          setBusy(false);
        }
      });
  });
  useEffect(() => {
    const controller = new AbortController();
    openInitial(controller.signal);
    return () => controller.abort();
  }, []);

  return {
    area,
    current,
    text,
    dirty,
    noteSession,
    busy,
    uploading,
    setUploading,
    error,
    dismissError: () => setError(""),
    updateNote,
    save,
    switchTo,
    togglePin,
    deleteNote,
    uploadImage,
    currentPinned,
    noteFolder,
    moveNote,
    palette: {
      api,
      docs,
      currentId: current?.id,
      loading: listing,
      error: listError,
      revision,
      onPreview: prefetch,
    },
  };
}
