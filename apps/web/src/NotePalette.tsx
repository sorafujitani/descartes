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
  inFolder,
  messageOf,
  normalizeSearch,
  rankResults,
  searchTerms,
  type client,
  type SearchResult,
  type Summary,
} from "@descartes/shared";

import { FolderBar, type FolderControls } from "./Folders";
import { recentNotes } from "./recentNotes";

type Row = Summary & { snippet?: string };
/** Rows re-render only when their own state changes, not on every highlight move. */
const PaletteRow = memo(function PaletteRow({
  doc,
  index,
  active,
  current,
  onHover,
  onChoose,
  folders,
}: {
  doc: Row;
  folders: FolderControls | undefined;
  index: number;
  active: boolean;
  current: boolean;
  onHover: (index: number) => void;
  onChoose: (id: string) => void;
}) {
  return (
    <li className="folder-row">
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
      {!!folders?.state.folders.length && (
        <select
          aria-label={doc.title + " の移動先"}
          value={folders.state.assignments[doc.id] ?? "root"}
          disabled={folders.saving}
          onChange={(event) =>
            void folders.change({
              type: "move",
              id: doc.id,
              folder: event.target.value,
              previous: folders.state.assignments[doc.id] ?? "root",
            })
          }
        >
          <option value="root">メモ</option>
          {folders.state.folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      )}
    </li>
  );
});
type Props = {
  api: ReturnType<typeof client>;
  folders?: FolderControls;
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
export const NotePalette = memo(function NotePalette({ open, ...props }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [fullText, setFullText] = useState(false);
  const { onClose } = props;
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!open) {
      if (element.open) element.close();
      return;
    }
    if (!element.open) element.showModal?.();
    const focus = requestAnimationFrame(() => field.current?.focus());
    // The mobile keyboard shrinks the visible viewport without changing 100vh.
    const viewport = window.visualViewport;
    if (!viewport) return () => cancelAnimationFrame(focus);
    const updateViewport = () => {
      element.style.setProperty("--palette-viewport-height", `${viewport.height}px`);
      element.style.setProperty("--palette-viewport-top", `${viewport.offsetTop}px`);
    };
    updateViewport();
    viewport.addEventListener("resize", updateViewport);
    viewport.addEventListener("scroll", updateViewport);
    return () => {
      cancelAnimationFrame(focus);
      viewport.removeEventListener("resize", updateViewport);
      viewport.removeEventListener("scroll", updateViewport);
    };
  }, [open]);
  return (
    <dialog
      ref={dialog}
      className="palette"
      onKeyDown={(event) => {
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === "n" &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          props.onSelect();
          onClose();
        }
      }}
      aria-label="ノート一覧"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      {open && (
        <PaletteSearch {...props} field={field} fullText={fullText} setFullText={setFullText} />
      )}
    </dialog>
  );
});

// Each opening gets a fresh query, selection and request lifetime. Only the search mode persists.
function PaletteSearch({
  api,
  folders,
  docs,
  currentId,
  error,
  loading,
  revision = 0,
  onClose,
  onSelect,
  onPreview,
  field,
  fullText,
  setFullText,
}: Omit<Props, "open"> & {
  field: React.RefObject<HTMLInputElement | null>;
  fullText: boolean;
  setFullText: (value: boolean) => void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<SearchResult[]>([]);
  const [searchDone, setSearchDone] = useState(true);
  const [searchError, setSearchError] = useState("");
  const [active, setActive] = useState(0);
  const [recent] = useState(recentNotes);
  const deferred = useDeferredValue(query);
  const scope = folders?.scope;
  const groups = folders?.state;
  const indexed = useMemo(
    () =>
      docs
        .filter((doc) => !groups || inFolder(groups, doc.id, scope))
        .map((doc) => ({ doc, text: normalizeSearch(doc.title) })),
    [docs, groups, scope],
  );
  const pinnedIds = useMemo(
    () => new Set(docs.filter((doc) => doc.pinned).map((doc) => doc.id)),
    [docs],
  );
  const sections = useMemo((): { label: string; rows: Row[] }[] => {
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
  }, [indexed, pinnedIds, deferred, fullText, matches, recent]);
  const rows = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  /** No title matches the query: offer full-text search in place of an empty list. */
  const offerFullText = !fullText && Boolean(deferred.trim()) && !rows.length;
  const searchText = () => {
    setFullText(true);
    field.current?.focus();
  };
  const highlighted = rows[active]?.id;
  useEffect(() => {
    if (!highlighted || !onPreview) return;
    // Wait until the highlight settles, so arrowing through the list reads only where it stops.
    const timer = setTimeout(() => onPreview(highlighted), 150);
    return () => clearTimeout(timer);
  }, [highlighted, onPreview]);
  useEffect(() => setActive(0), [deferred, fullText, scope, groups]);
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
        const result = await api.search(
          query,
          controller.signal,
          (items) => {
            if (!controller.signal.aborted) setMatches(items);
          },
          scope,
        );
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
  }, [api, query, fullText, revision, scope, groups]);
  const choose = useCallback(
    (id?: string) => {
      onSelect(id);
      onClose();
    },
    [onSelect, onClose],
  );
  let index = -1;
  return (
    <>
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
              setFullText(!fullText);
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
      {folders && <FolderBar controls={folders} focus={() => field.current?.focus()} />}
      {folders?.error && <p role="alert">{folders.error}</p>}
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
                    folders={folders}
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
    </>
  );
}
