import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  messageOf,
  normalizeSearch,
  rankResults,
  searchTerms,
  type client,
  type SearchResult,
  type Summary,
} from "@descartes/shared";

const recentKey = "recentNotes";
/** Notes opened most recently, newest first (ids only; titles come from the list). */
export function recentNotes(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}
export function rememberNote(id: string) {
  try {
    localStorage.setItem(
      recentKey,
      JSON.stringify([id, ...recentNotes().filter((other) => other !== id)].slice(0, 12)),
    );
  } catch {
    /* Storage may be unavailable (private mode); recents are only a convenience. */
  }
}
/** A note deleted elsewhere is no longer offered as the note to reopen. */
export function forgetNote(id: string) {
  try {
    localStorage.setItem(recentKey, JSON.stringify(recentNotes().filter((other) => other !== id)));
  } catch {
    /* Storage may be unavailable (private mode); recents are only a convenience. */
  }
}

type Row = Summary & { snippet?: string };
/** Rows re-render only when their own state changes, not on every highlight move. */
const PaletteRow = memo(function PaletteRow({
  doc,
  index,
  active,
  current,
  onHover,
  onChoose,
}: {
  doc: Row;
  index: number;
  active: boolean;
  current: boolean;
  onHover: (index: number) => void;
  onChoose: (id: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-index={index}
        className={active ? "active" : undefined}
        aria-current={current ? "page" : undefined}
        onMouseMove={() => onHover(index)}
        onClick={() => onChoose(doc.id)}
      >
        <span className="palette-row-head">
          {doc.pinned && (
            <svg
              className="palette-pin"
              aria-hidden="true"
              viewBox="0 0 16 16"
              width="12"
              height="12"
            >
              <path
                d="M6 2.5h4l.5 4 2 2v1H8.75V13.5L8 14.5l-.75-1V9.5H3.5v-1l2-2 .5-4Z"
                fill="currentColor"
                stroke="currentColor"
                strokeWidth="1"
                strokeLinejoin="round"
              />
            </svg>
          )}
          <span className="palette-title">{doc.title || "無題"}</span>
        </span>
        {doc.snippet && <small className="search-snippet">{doc.snippet}</small>}
      </button>
    </li>
  );
});
type Props = {
  api: ReturnType<typeof client>;
  docs: Summary[];
  currentId?: string | undefined;
  open: boolean;
  error: string;
  loading: boolean;
  revision?: number;
  onClose: () => void;
  onSelect: (id?: string) => void;
  /** The highlighted note, so it can be read before it is chosen. */
  onPreview?: (id: string) => void;
};
/**
 * The note switcher (⌘P): a search field over the notes, recently opened ones first, with an
 * optional full-text search. Keyboard: type to filter, ↑↓ to choose, Return to open, Tab to
 * switch full-text search on or off, Esc to close. Shift+Tab still moves the focus, so the
 * checkbox and buttons stay reachable from the keyboard. When no title matches, the only row
 * offers to search the text instead.
 */
export const NotePalette = memo(function NotePalette({
  api,
  docs,
  currentId,
  open,
  error,
  loading,
  revision = 0,
  onClose,
  onSelect,
  onPreview,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [fullText, setFullText] = useState(false);
  const [matches, setMatches] = useState<SearchResult[]>([]);
  const [searchDone, setSearchDone] = useState(true);
  const [searchError, setSearchError] = useState("");
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const deferred = useDeferredValue(query);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!open) {
      if (element.open) element.close();
      return;
    }
    if (!element.open) {
      setQuery("");
      setActive(0);
      setRecent(recentNotes());
      element.showModal?.();
      requestAnimationFrame(() => field.current?.focus());
    }
    // The mobile keyboard shrinks the visible viewport without changing 100vh.
    const viewport = window.visualViewport;
    if (!viewport) return;
    const updateViewport = () => {
      element.style.setProperty("--palette-viewport-height", `${viewport.height}px`);
      element.style.setProperty("--palette-viewport-top", `${viewport.offsetTop}px`);
    };
    updateViewport();
    viewport.addEventListener("resize", updateViewport);
    viewport.addEventListener("scroll", updateViewport);
    return () => {
      viewport.removeEventListener("resize", updateViewport);
      viewport.removeEventListener("scroll", updateViewport);
    };
  }, [open]);
  const indexed = useMemo(
    () => docs.map((doc) => ({ doc, text: normalizeSearch(doc.title) })),
    [docs],
  );
  const pinnedIds = useMemo(
    () => new Set(docs.filter((doc) => doc.pinned).map((doc) => doc.id)),
    [docs],
  );
  const sections = useMemo((): { label: string; rows: Row[] }[] => {
    // A closed switcher keeps no rows, so list updates and typing in the note stay cheap.
    if (!open) return [];
    if (fullText && deferred.trim()) {
      const ranked = rankResults(
        matches.map((item) => {
          const isPinned = item.pinned || pinnedIds.has(item.id);
          return isPinned ? { ...item, pinned: true } : item;
        }),
      );
      return [{ label: "", rows: ranked }];
    }
    const terms = searchTerms(deferred);
    const found = indexed
      .filter(({ text }) => terms.every((term) => text.includes(term)))
      .map(({ doc }) => doc);
    const byId = new Map(found.map((doc) => [doc.id, doc]));
    const pinned = found.filter((doc) => doc.pinned);
    const pinnedSet = new Set(pinned.map((doc) => doc.id));
    const recents = recent.flatMap((id) =>
      !pinnedSet.has(id) && byId.has(id) ? [byId.get(id)!] : [],
    );
    const recentSet = new Set(recents.map((doc) => doc.id));
    const rest = found.filter((doc) => !pinnedSet.has(doc.id) && !recentSet.has(doc.id));
    if (terms.length) return [{ label: "", rows: [...pinned, ...recents, ...rest] }];
    return [
      { label: "ピン留め", rows: pinned },
      { label: "最近", rows: recents },
      { label: "すべてのノート", rows: rest },
    ].filter((section) => section.rows.length);
  }, [open, indexed, pinnedIds, deferred, fullText, matches, recent]);
  const rows = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  /** No title matches the query: offer full-text search in place of an empty list. */
  const offerFullText = open && !fullText && Boolean(deferred.trim()) && !rows.length;
  const searchText = () => {
    setFullText(true);
    field.current?.focus();
  };
  const highlighted = rows[active]?.id;
  useEffect(() => {
    if (!open || !highlighted || !onPreview) return;
    // Wait until the highlight settles, so arrowing through the list reads only where it stops.
    const timer = setTimeout(() => onPreview(highlighted), 150);
    return () => clearTimeout(timer);
  }, [open, highlighted, onPreview]);
  useEffect(() => setActive(0), [deferred, fullText]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  useEffect(() => {
    setMatches([]);
    setSearchError("");
    if (!fullText || !query.trim()) {
      setSearchDone(true);
      return;
    }
    const controller = new AbortController();
    setSearchDone(false);
    const timer = setTimeout(async () => {
      try {
        const result = await api.search(query, controller.signal, (items) => {
          if (!controller.signal.aborted) setMatches(items);
        });
        if (!controller.signal.aborted) setMatches(result.items);
      } catch (error) {
        if (!controller.signal.aborted) setSearchError(messageOf(error));
      } finally {
        if (!controller.signal.aborted) setSearchDone(true);
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, query, fullText, revision]);
  const choose = useCallback(
    (id?: string) => {
      onSelect(id);
      onClose();
    },
    [onSelect, onClose],
  );
  let index = -1;
  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="ノート一覧"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="palette-search">
        <input
          ref={field}
          type="search"
          aria-label={fullText ? "本文も検索" : "ノートを検索"}
          aria-describedby="palette-keys"
          placeholder={fullText ? "本文も検索…" : "ノートを検索…"}
          value={query}
          maxLength={200}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            // Keys that commit IME input are not commands; Safari reports them only as keyCode 229.
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setActive((value) => Math.max(0, Math.min(rows.length - 1, value + step)));
            } else if (event.key === "Escape") {
              // Escape in the search field closes the switcher (not just clears the field).
              event.preventDefault();
              onClose();
            } else if (
              event.key === "Tab" &&
              !event.shiftKey &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey
            ) {
              event.preventDefault();
              setFullText((value) => !value);
            } else if (event.key === "Enter" && rows[active]) {
              event.preventDefault();
              choose(rows[active].id);
            } else if (event.key === "Enter" && offerFullText) {
              event.preventDefault();
              searchText();
            }
          }}
        />
        <label className="palette-mode">
          <input
            type="checkbox"
            checked={fullText}
            onChange={(event) => setFullText(event.target.checked)}
          />
          本文も検索
        </label>
      </div>
      <ul ref={list} className="palette-list" aria-label="ノート">
        {sections.map((section) => (
          <li key={section.label || "results"}>
            {section.label && <small className="palette-section">{section.label}</small>}
            <ul>
              {section.rows.map((doc) => {
                index++;
                return (
                  <PaletteRow
                    key={doc.id}
                    doc={doc}
                    index={index}
                    active={index === active}
                    current={currentId === doc.id}
                    onHover={setActive}
                    onChoose={choose}
                  />
                );
              })}
            </ul>
          </li>
        ))}
        {offerFullText && (
          <li>
            <button type="button" className="active palette-action" onClick={searchText}>
              本文を検索: <span className="palette-title">{deferred.trim()}</span>
            </button>
          </li>
        )}
      </ul>
      {(searchError || error) && <p role="alert">{searchError || error}</p>}
      {!rows.length && !offerFullText && !loading && searchDone && !searchError && !error && (
        <p className="palette-empty">
          {query.trim() ? "見つかりません" : "ノートはまだありません"}
        </p>
      )}
      <div className="palette-footer">
        <button type="button" onClick={() => choose()}>
          ＋ 新規ノート <kbd>⌘N</kbd>
        </button>
        <small id="palette-keys">
          ↑↓ で選択 · Return で開く · Tab で{fullText ? "タイトルだけ検索" : "本文も検索"} · Esc
          で閉じる
        </small>
      </div>
    </dialog>
  );
});
