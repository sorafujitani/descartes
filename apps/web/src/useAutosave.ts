import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { messageOf, titleOf, ApiError, type client, type Document } from "@descartes/shared";
import { clearDraft, saveDraft } from "./draftCache";
import { rememberNote } from "./NotePalette";

/** The text of a new, empty note. */
export const blank = "# ";
/**
 * Autosave waits for a pause in typing, but never leaves continuous typing unsaved for longer than
 * the maximum delay. Every save is a Git commit, and GitHub limits content-creating requests
 * (roughly 80 per minute and 500 per hour), so saves are coalesced instead of sent per keystroke,
 * and the delays are long enough that a writing session makes few commits. Nothing waits for them
 * when it matters: leaving the window, hiding or closing the page, switching notes and ⌘S save
 * at once.
 */
export const autosaveTiming = { idle: 10_000, max: 60_000, retry: 30_000, verify: 5_000 };
const untitled = "1行目に「# タイトル」を入力してください。";

type Writing = {
  draft: string;
  again: boolean;
  /** The draft identity captured when this request started. */
  draftKey: string;
  /** The next request must outlive the page, which is being hidden or closed. */
  keepalive: boolean;
  /** Ends a wait for the cached copy's check, so a save for a page being left is sent at once. */
  hurry: () => void;
  promise: Promise<boolean>;
};

/**
 * Saving the open note: the autosave timers, explicit ⌘S saves, and saves when the page is left.
 * The caller owns the text and the shown document; this hook reads them through refs so that
 * saves started by an earlier render still see the newest values.
 */
export function useAutosave({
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
  onSaved,
  verifying,
  draftKey,
  draftBase,
}: {
  api: ReturnType<typeof client>;
  upsert: (doc: Document) => void;
  text: string;
  dirty: boolean;
  /** An image is being uploaded into the note; closing the page would lose it, so it warns too. */
  uploading: boolean;
  latestText: RefObject<string>;
  currentRef: RefObject<Document | undefined>;
  /** Set while a blocking operation (loading, switching) runs; autosave waits. */
  operation: RefObject<boolean>;
  setCurrent: Dispatch<SetStateAction<Document | undefined>>;
  setError: Dispatch<SetStateAction<string>>;
  /** Called for every acknowledged save, also when another document is shown by then. */
  onSaved: (doc: Document, markdown: string, draftKey: string) => void;
  /**
   * Pending while the shown note's cached copy is being checked. Saves wait for it, but at most
   * `autosaveTiming.verify`, and a save for a page being left does not wait at all.
   */
  verifying: () => Promise<void> | undefined;
  /** The current note base, captured as a prop so a draft can be restored after a reload. */
  draftKey: string;
  draftBase: Document | undefined;
}) {
  /** Incremented whenever another document is shown, so late save responses cannot apply to it. */
  const session = useRef(0);
  const currentKey = useRef(draftKey);
  currentKey.current = draftKey;
  /** A conflict stops autosave until an explicit save succeeds or another document is opened. */
  const pausedRef = useRef(false);
  const writing = useRef<Writing | null>(null);
  /** A check that outlasted the wait bound; later saves do not wait for it again. */
  const abandoned = useRef<Promise<void>>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirtySince = useRef<number | null>(null);
  // Undo may match the old base, but a pending request will replace that base.
  const unsaved = () =>
    latestText.current !== (currentRef.current?.markdown ?? blank) ||
    (writing.current !== null && latestText.current !== writing.current.draft);
  function schedule(delay: number) {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => autosaveRef.current(), delay);
  }
  /**
   * Saves the latest text with one request at a time, each based on the SHA acknowledged by the
   * previous one. A call while a save is in flight joins it and, if the text has changed since that
   * save started, queues exactly one more save of the newest text. A keepalive call also makes
   * the next request a keepalive one and ends a wait for the cached copy's check. Resolves `false`
   * on failure.
   */
  function flush(keepalive = false): Promise<boolean> {
    const active = writing.current;
    if (active) {
      if (latestText.current !== active.draft) active.again = true;
      if (keepalive) {
        active.keepalive = true;
        active.hurry();
      }
      return active.promise;
    }
    if (!unsaved()) return Promise.resolve(true);
    if (pausedRef.current) return Promise.resolve(false);
    let hurry!: () => void;
    const hurried = new Promise<void>((resolve) => (hurry = resolve));
    const state: Writing = {
      draft: latestText.current,
      again: false,
      draftKey: currentKey.current,
      keepalive,
      hurry,
      promise: Promise.resolve(true),
    };
    writing.current = state;
    state.promise = (async () => {
      let owner = session.current;
      try {
        // A cached copy's SHA may be outdated, so saves wait briefly for the server's version. A
        // save for a page being left, or one after a check that hangs, uses the cached SHA: the
        // server rejects an outdated one as a conflict.
        const pending = verifying();
        if (pending && !state.keepalive && pending !== abandoned.current) {
          let bound: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<"late">((resolve) => {
            bound = setTimeout(() => resolve("late"), autosaveTiming.verify);
          });
          if ((await Promise.race([pending, hurried, late])) === "late")
            abandoned.current = pending;
          clearTimeout(bound);
          // The answer showed the text is based on an outdated version; that save would conflict.
          if (pausedRef.current) return false;
          owner = session.current;
        }
        while (true) {
          const draft = latestText.current;
          const base = currentRef.current;
          if (draft === (base?.markdown ?? blank)) return true;
          if (!titleOf(draft)) return false;
          state.draft = draft;
          state.again = false;
          const options = { keepalive: state.keepalive };
          state.keepalive = false;
          const doc = await api.save(draft, base, options);
          upsert(doc);
          onSaved(doc, draft, state.draftKey);
          rememberNote(doc.id);
          if (owner !== session.current) return true;
          currentRef.current = doc;
          // The response acknowledges only the submitted snapshot, never newer keystrokes.
          setCurrent(doc);
          setError("");
          try {
            const url = new URL(location.href);
            url.searchParams.set("doc", doc.id);
            history.replaceState(null, "", url);
          } catch {
            /* location.href is always a valid URL in a browser. */
          }
          if (!state.again) return true;
        }
      } catch (error) {
        if (owner !== session.current) return false;
        setError(messageOf(error));
        if (error instanceof ApiError && error.status === 409) {
          // Retrying cannot resolve a conflict; keep the draft and wait for the user.
          pausedRef.current = true;
          setError(
            messageOf(error) +
              " 自動保存を止めています。内容を控えてから開き直すか、⌘S で上書きを再試行してください。",
          );
        } else schedule(autosaveTiming.retry);
        return false;
      } finally {
        writing.current = null;
      }
    })();
    return state.promise;
  }
  /** Saves quietly when allowed; untitled drafts and paused (conflicting) notes are left alone. */
  function autosave(keepalive = false) {
    dirtySince.current = null;
    if (pausedRef.current || !unsaved() || !titleOf(latestText.current)) return;
    // A page being left still hurries a save in flight, also one a switch is waiting for.
    if (operation.current && !(keepalive && writing.current)) return;
    void flush(keepalive);
  }
  const autosaveRef = useRef(autosave);
  autosaveRef.current = autosave;
  /** ⌘S saves now (otherwise autosave does). It also retries after a conflict or a failure. */
  async function save() {
    if (operation.current || !unsaved()) return;
    if (!titleOf(latestText.current)) {
      setError(untitled);
      return;
    }
    pausedRef.current = false;
    await flush();
  }
  /** Stops autosave as a conflict does, until an explicit save succeeds or another note is opened. */
  function pause(message: string) {
    pausedRef.current = true;
    setError(message);
  }
  /** Another document is shown: drop late responses for the old one and resume autosave. */
  function startSession() {
    session.current++;
    pausedRef.current = false;
  }
  const persistedKey = useRef<string | undefined>(undefined);
  const checkpoint = useRef<(() => void) | undefined>(undefined);
  const checkpointTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function persistNow() {
    clearTimeout(checkpointTimer.current);
    checkpointTimer.current = undefined;
    checkpoint.current?.();
    checkpoint.current = undefined;
  }
  useEffect(() => {
    if (!dirty) {
      checkpoint.current = undefined;
      if (persistedKey.current === draftKey) clearDraft(draftKey);
      persistedKey.current = undefined;
      return;
    }
    checkpoint.current = () => {
      if (latestText.current !== text || currentRef.current !== draftBase) return;
      if (saveDraft(draftKey, text, draftBase)) persistedKey.current = draftKey;
      else setError((error) => error || "この端末に下書きを保存できませんでした。");
    };
    // A bounded throttle avoids synchronously serializing every draft on each IME update.
    checkpointTimer.current ??= setTimeout(persistNow, 350);
  }, [draftBase, draftKey, dirty, text]);
  useEffect(() => {
    // Registered only when needed: a beforeunload listener can keep the page out of the back/forward cache.
    if (!dirty && !uploading && !writing.current) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (!uploading && !unsaved()) return;
      // Start saving immediately, but still warn: the save is not confirmed until it is acknowledged,
      // and an image being uploaded is not in the text yet.
      persistNow();
      autosaveRef.current(true);
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, uploading]);
  useEffect(() => {
    if (!dirty) {
      dirtySince.current = null;
      clearTimeout(timer.current);
      return;
    }
    const now = Date.now();
    dirtySince.current ??= now;
    schedule(
      Math.max(0, Math.min(autosaveTiming.idle, dirtySince.current + autosaveTiming.max - now)),
    );
  }, [text, dirty]);
  useEffect(() => {
    // Leaving the window, hiding the tab (the last reliable moment on mobile) or closing it saves now.
    const now = () => {
      persistNow();
      autosaveRef.current();
    };
    const leaving = () => {
      persistNow();
      autosaveRef.current(true);
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") leaving();
    };
    window.addEventListener("blur", now);
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leaving);
    return () => {
      window.removeEventListener("blur", now);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leaving);
      clearTimeout(checkpointTimer.current);
      checkpointTimer.current = undefined;
      clearTimeout(timer.current);
    };
  }, []);
  return { flush, save, unsaved, startSession, pause, waitForSave: () => writing.current?.promise };
}
