/**
 * The note editor embedded in the Mac app (WKWebView). It is the same CodeMirror NoteView as the
 * web app, with an optional Vim keymap here. The page talks to Swift through
 * `window.webkit.messageHandlers.descartes` and exposes `window.descartes` for Swift to call.
 */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { CodeMirror, getCM, vim } from "@replit/codemirror-vim";
import { caretBelowTitle, findMatch } from "@descartes/shared";
import { NoteView, type EditCommand, type NoteViewHandle } from "./NoteView";
import { revealModalSyntax } from "./live-markdown";
import "@sorafujitani/document-design-system/tokens.css";
import "@sorafujitani/document-design-system/theme.css";
import "./style.css";
import "./editor.css";

type Message =
  | { type: "ready" }
  | { type: "save" }
  | { type: "vim-mode"; mode: string }
  | { type: "change"; revision: number; markdown: string; persist: boolean }
  | { type: "found"; found: boolean };
export type EditorBridge = {
  /**
   * Shows another note (or a reloaded one): a fresh editor with its own undo history. Without
   * `caret`, the caret starts on the line below the title.
   */
  load(markdown: string, caret?: number | null, revision?: number): void;
  configure(options: {
    readOnly?: boolean;
    raw?: boolean;
    zoom?: number;
    vimEnabled?: boolean;
  }): void;
  command(name: EditCommand): boolean;
  find(action: "show" | "next" | "previous"): void;
  focus(): void;
  /** For tests and automation. */
  text(): string;
  select(start: number, end: number): void;
};
declare global {
  interface Window {
    descartes?: EditorBridge;
    webkit?: { messageHandlers?: { descartes?: { postMessage(message: Message): void } } };
  }
}
const post = (message: Message) => window.webkit?.messageHandlers?.descartes?.postMessage(message);

// :w uses the same save path as ⌘S; the embedded editor does not own the document on disk.
CodeMirror.commands.save = () => post({ type: "save" });
const outsideInsertMode = (view: EditorView) => getCM(view)?.state.vim?.insertMode === false;
const setVimTextEntry = StateEffect.define<boolean>();
const vimTextEntry = StateField.define({
  create: () => false,
  update(canType, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setVimTextEntry)) canType = effect.value;
    }
    return canType;
  },
  // WebKit can let the macOS input method insert text without an actionable keydown.
  // In Normal and Visual modes keep the editor focusable, but don't expose a text input.
  // This only controls the DOM: Vim commands can still change the document.
  provide: (field) => Prec.high(EditorView.editable.from(field)),
});
const vimKeyboard = [
  vim(),
  vimTextEntry,
  EditorView.contentAttributes.of({ tabindex: "0" }),
  EditorState.allowMultipleSelections.of(true),
  revealModalSyntax.of(true),
  // Unmapped keys can reach the normal Markdown keymap. Don't insert tabs or line breaks there
  // in Normal or Visual mode; modified app shortcuts such as ⌘Return still pass through.
  keymap.of(
    ["Tab", "Shift-Tab", "Enter", "Shift-Enter"].map((key) => ({ key, run: outsideInsertMode })),
  ),
  ViewPlugin.fromClass(
    class {
      private readonly cm;
      private readonly report = ({ mode, subMode }: { mode: string; subMode?: string }) => {
        // A mode change may be triggered by a selection update, so do not dispatch reentrantly.
        queueMicrotask(() => {
          const vimState = this.cm?.state.vim;
          if (!vimState) return;
          if (this.view.state.field(vimTextEntry, false) !== vimState.insertMode) {
            this.view.dispatch({ effects: setVimTextEntry.of(vimState.insertMode) });
          }
          post({ type: "vim-mode", mode: subMode || mode });
        });
      };
      constructor(private readonly view: EditorView) {
        this.cm = getCM(view);
        this.cm?.on("vim-mode-change", this.report);
        this.report({ mode: "normal" });
      }
      destroy() {
        this.cm?.off("vim-mode-change", this.report);
      }
    },
  ),
];

function EditorApp() {
  const [note, setNote] = useState({ markdown: "# ", key: 0, caret: 2, revision: -1 });
  const [options, setOptions] = useState({ readOnly: false, raw: false, vimEnabled: false });
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState("");
  const [missing, setMissing] = useState(false);
  const editor = useRef<NoteViewHandle>(null);
  const finder = useRef<HTMLInputElement>(null);
  const queryRef = useRef(query);
  queryRef.current = query;
  function find(forward: boolean) {
    const field = editor.current;
    if (!field) return;
    const match = findMatch(
      field.value,
      queryRef.current,
      forward ? field.selectionEnd : field.selectionStart,
      forward,
    );
    setMissing(Boolean(queryRef.current) && !match);
    if (match) field.setSelectionRange(match.start, match.end);
    post({ type: "found", found: Boolean(match) });
  }
  const findRef = useRef(find);
  findRef.current = find;
  useEffect(() => {
    window.descartes = {
      load(markdown, caret, revision) {
        setMissing(false);
        setNote((current) => ({
          markdown,
          revision: revision ?? current.revision,
          key: current.key + 1,
          caret: caret ?? caretBelowTitle(markdown),
        }));
      },
      configure({ readOnly, raw, zoom, vimEnabled }) {
        setOptions((current) => ({
          readOnly: readOnly ?? current.readOnly,
          raw: raw ?? current.raw,
          vimEnabled: vimEnabled ?? current.vimEnabled,
        }));
        if (zoom) document.documentElement.style.fontSize = (15 * zoom) / 10 + "px";
      },
      command: (name) => editor.current?.command(name) ?? false,
      find(action) {
        if (action === "show") {
          setFinding(true);
          requestAnimationFrame(() => finder.current?.select());
        } else findRef.current(action === "next");
      },
      focus: () => editor.current?.focus(),
      text: () => editor.current?.value ?? "",
      select: (start, end) => editor.current?.setSelectionRange(start, end),
    };
    post({ type: "ready" });
  }, []);
  return (
    <>
      {finding && (
        <div className="find-bar" role="search">
          <input
            ref={finder}
            aria-label="本文内を検索"
            placeholder="本文内を検索"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setMissing(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                find(!event.shiftKey);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setFinding(false);
                editor.current?.focus();
              }
            }}
          />
          <small>{missing ? "見つかりません" : "Return：次 · ⇧Return：前 · Esc：閉じる"}</small>
        </div>
      )}
      <div className="embedded-note">
        <NoteView
          key={note.key}
          ref={editor}
          markdown={note.markdown}
          focusAt={note.caret}
          readOnly={options.readOnly}
          raw={options.raw}
          keyboardExtension={options.vimEnabled && !options.readOnly ? vimKeyboard : undefined}
          assetUrl={(name) => "asset/" + name}
          onChange={(markdown, persist) =>
            post({ type: "change", revision: note.revision, markdown, persist: !!persist })
          }
        />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<EditorApp />);
