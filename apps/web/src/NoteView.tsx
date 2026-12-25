import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import {
  Annotation,
  Compartment,
  EditorState,
  Transaction,
  type Extension,
} from "@codemirror/state";
import { linkAt, todoShortcut, wrapOnType } from "@descartes/shared";
import { EditorView, drawSelection, keymap } from "@codemirror/view";
import { defaultKeymap, history, isolateHistory, historyKeymap } from "@codemirror/commands";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { Language, syntaxHighlighting } from "@codemirror/language";
import type { MarkdownParser } from "@lezer/markdown";
import {
  applyEdit,
  noteKeymap,
  pasteAsLink,
  persistTask,
  runCommand,
  type EditCommand,
} from "./editor-commands";
import { noteTheme, proseHighlight } from "./editor-theme";
import { assetSource, liveExtensions } from "./live-markdown";
import { imageFiles, pendingUploads, uploadImages } from "./image-upload";

export { assetSource } from "./live-markdown";
export { runCommand, type EditCommand } from "./editor-commands";
export type NoteViewHandle = {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  /** Runs an editing command (menus, the Mac app's bridge); false when it does not apply. */
  command(name: EditCommand): boolean;
  /** Uploads images to the caret (with `uploadImage`; otherwise does nothing). */
  uploadImages(files: readonly File[]): void;
  /** True while an image is being uploaded into this editor. */
  readonly uploading: boolean;
  /** Resolves once no image upload into this editor is in progress (and its image is inserted). */
  uploaded(): Promise<void>;
};
const externalChange = Annotation.define<boolean>();
const noKeyboardExtension: Extension = [];

// Extend the bare GFM language without pulling in the HTML, CSS and JavaScript parsers.
const noteLanguage = new Language(
  markdownLanguage.data,
  (markdownLanguage.parser as MarkdownParser).configure({
    parseBlock: [
      {
        // A single dash starts an empty list item, not an underline for the preceding paragraph.
        // Longer underlines still work as Setext headings.
        name: "EmptyDashList",
        endLeaf: (_context, line) => /^-[ \t]*$/.test(line.text.slice(line.pos)),
      },
    ],
  }),
  [],
  markdownLanguage.name,
);

type NoteViewProps = {
  ref?: Ref<NoteViewHandle>;
  markdown: string;
  onChange: (next: string, persist?: boolean) => void;
  /** Single-range edits for the native mirror, in the original UTF-16 coordinates. */
  onPatch?: (edit: {
    from: number;
    to: number;
    insert: string;
    length: number;
    persist: boolean;
  }) => void;
  focusAt?: number | null;
  readOnly?: boolean;
  /** Show the raw Markdown: no hidden marks, widgets or typing shortcuts (Mac source mode). */
  raw?: boolean;
  /** Optional keybindings that should take precedence over the default editor keys. */
  keyboardExtension?: Extension;
  /** Resolves repository image names to URLs; the web app uses /api/assets/. */
  assetUrl?: (name: string) => string;
  /**
   * Uploads a pasted, dropped or chosen image and resolves to its Markdown path; it reports its
   * own errors and rejects to insert nothing. Without it (the Mac app), images are not taken.
   */
  uploadImage?: (file: File) => Promise<string>;
  /** Called when uploading into this editor starts (true) and when it is over or the editor is gone. */
  onUploading?: (uploading: boolean) => void;
};

/** One document, one selection/undo history. Markdown is never split into form fields or reserialized. */
export function NoteView({
  ref,
  markdown: source,
  onChange,
  onPatch,
  focusAt,
  readOnly = false,
  raw = false,
  keyboardExtension = noKeyboardExtension,
  assetUrl,
  uploadImage,
  onUploading,
}: NoteViewProps) {
  const root = useRef<HTMLElement>(null);
  const editor = useRef<EditorView | null>(null);
  const [access] = useState(() => new Compartment());
  const [keyboard] = useState(() => new Compartment());
  const [live] = useState(() => new Compartment());
  // CodeMirror listeners and the imperative upload handle outlive individual renders.
  // Publish callbacks only after React commits, before dispatching any reconfiguration.
  const handlers = useRef({ raw, onChange, onPatch, uploadImage, onUploading });
  useLayoutEffect(() => {
    handlers.current = { raw, onChange, onPatch, uploadImage, onUploading };
  }, [raw, onChange, onPatch, uploadImage, onUploading]);
  /** Uploads in progress, each settled once its images are inserted. */
  const uploads = useRef(new Set<Promise<void>>());
  /** Starts uploading `files` to `pos`; editing goes on meanwhile. */
  const startUpload = (view: EditorView, files: readonly File[], pos: number) => {
    const upload = handlers.current.uploadImage;
    if (!upload || !files.length) return false;
    const done = uploadImages(view, files, pos, upload, () => editor.current === view).finally(
      () => {
        uploads.current.delete(done);
        // A destroyed editor already reported that it stopped uploading.
        if (!uploads.current.size && editor.current === view) handlers.current.onUploading?.(false);
      },
    );
    uploads.current.add(done);
    if (uploads.current.size === 1) handlers.current.onUploading?.(true);
    return true;
  };
  /** The editor's text as last emitted or applied; echoing it back needs no comparison. */
  const synced = useRef(source);
  /**
   * A read-only (non-editable) editor cannot take focus, and the Mac app opens notes while it is
   * still busy. Such a request is kept and honored once the editor becomes editable.
   */
  const pendingFocus = useRef(false);
  const focusWhenEditable = () => {
    const view = editor.current;
    pendingFocus.current = Boolean(view?.state.readOnly);
    if (view && !view.state.readOnly) view.focus();
  };
  useImperativeHandle(
    ref,
    () => ({
      get value() {
        return editor.current?.state.sliceDoc() ?? "";
      },
      get selectionStart() {
        const state = editor.current?.state;
        return state ? state.sliceDoc(0, state.selection.main.from).length : 0;
      },
      get selectionEnd() {
        const state = editor.current?.state;
        return state ? state.sliceDoc(0, state.selection.main.to).length : 0;
      },
      focus() {
        focusWhenEditable();
      },
      setSelectionRange(start, end) {
        const view = editor.current;
        if (view) {
          const source = view.state.sliceDoc();
          view.dispatch({
            selection: {
              anchor: view.state.toText(source.slice(0, Math.max(0, start))).length,
              head: view.state.toText(source.slice(0, Math.max(0, end))).length,
            },
            scrollIntoView: true,
          });
        }
      },
      command(name) {
        return editor.current ? runCommand(editor.current, name) : false;
      },
      uploadImages(files) {
        const view = editor.current;
        if (view && startUpload(view, files, view.state.selection.main.head)) focusWhenEditable();
      },
      get uploading() {
        return uploads.current.size > 0;
      },
      async uploaded() {
        while (uploads.current.size) await Promise.allSettled(uploads.current);
      },
    }),
    [],
  );
  useLayoutEffect(() => {
    if (!root.current) return;
    /** After "[]" becomes "- [ ] ", the space typed next would double the separator. */
    let absorbSpaceAt: number | null = null;
    /** The todo shortcut for text committed by an IME, once the composition has ended. */
    const composedShortcut = (view: EditorView, tries = 5) => {
      if (editor.current !== view || handlers.current.raw || view.state.readOnly) return;
      if (view.composing || view.compositionStarted) {
        if (tries > 0) setTimeout(() => composedShortcut(view, tries - 1), 20);
        return;
      }
      const { head, empty } = view.state.selection.main;
      if (!empty || !head || !/[\]］」]/.test(view.state.doc.sliceString(head - 1, head))) return;
      const todo = todoShortcut(view.state.doc.toString(), head);
      if (!todo) return;
      view.dispatch({
        changes: { from: todo.from, to: todo.to, insert: todo.insert },
        selection: { anchor: todo.from + todo.insert.length },
        userEvent: "input.autoformat",
        annotations: isolateHistory.of("before"),
      });
      if (todo.absorbSpace) absorbSpaceAt = todo.from + todo.insert.length;
    };
    const view = new EditorView({
      parent: root.current,
      state: EditorState.create({
        doc: source,
        extensions: [
          EditorState.lineSeparator.of(source.includes("\r\n") ? "\r\n" : "\n"),
          history(),
          drawSelection(),
          EditorView.lineWrapping,
          access.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          keyboard.of(keyboardExtension),
          noteKeymap,
          noteLanguage,
          keymap.of([...historyKeymap, ...defaultKeymap]),
          syntaxHighlighting(proseHighlight),
          live.of(raw ? [] : liveExtensions),
          noteTheme,
          ...(assetUrl ? [assetSource.of(assetUrl)] : []),
          EditorView.inputHandler.of((view, from, to, insert) => {
            const absorb = absorbSpaceAt;
            absorbSpaceAt = null;
            // Let the IME own the selection until commit, including its first replacement.
            if (
              handlers.current.raw ||
              view.state.readOnly ||
              view.composing ||
              view.compositionStarted
            )
              return false;
            if (from !== to && insert.length === 1 && "*_`~[".includes(insert)) {
              const doc = view.state.doc.toString();
              const wrapped = wrapOnType(doc, { start: from, end: to }, insert);
              if (wrapped) {
                applyEdit(view, doc, wrapped, "input.type");
                return true;
              }
            }
            if (insert === " " && from === to && from === absorb) return true;
            if (!/[\]］」]$/.test(insert)) return false;
            const doc = view.state.doc.toString();
            const typed = doc.slice(0, from) + insert + doc.slice(to);
            const caret = from + insert.length;
            const todo = todoShortcut(typed, caret);
            if (!todo) return false;
            // The typed bracket first, then the conversion as its own undo step, so ⌘Z turns
            // "- [ ] " back into the "[]" you typed (as other editors' autoformat does).
            view.dispatch({
              changes: { from, to, insert },
              selection: { anchor: caret },
              userEvent: "input.type",
            });
            view.dispatch({
              changes: { from: todo.from, to: caret, insert: todo.insert },
              selection: { anchor: todo.from + todo.insert.length },
              userEvent: "input.autoformat",
              annotations: [isolateHistory.of("before"), Transaction.addToHistory.of(true)],
            });
            if (todo.absorbSpace) absorbSpaceAt = todo.from + todo.insert.length;
            return true;
          }),
          pasteAsLink,
          pendingUploads,
          EditorView.domEventHandlers({
            paste(event, view) {
              // Text wins: spreadsheets and documents also offer a picture of what was copied.
              if (!handlers.current.uploadImage || view.state.readOnly) return false;
              if (event.clipboardData?.getData("text/plain")) return false;
              const files = imageFiles(event.clipboardData);
              if (!files.length) return false;
              event.preventDefault();
              return startUpload(view, files, view.state.selection.main.head);
            },
            dragover(event, view) {
              if (!handlers.current.uploadImage || view.state.readOnly) return false;
              if (!event.dataTransfer?.types.includes("Files")) return false;
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              return true;
            },
            drop(event, view) {
              if (!handlers.current.uploadImage || view.state.readOnly) return false;
              const files = imageFiles(event.dataTransfer);
              if (!files.length) return false;
              event.preventDefault();
              const pos =
                view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
                view.state.selection.main.head;
              view.dispatch({ selection: { anchor: pos } });
              view.focus();
              return startUpload(view, files, pos);
            },
            compositionend(_event, view) {
              setTimeout(() => composedShortcut(view));
              return false;
            },
            click(event, view) {
              if (
                event.button !== 0 ||
                event.altKey ||
                event.shiftKey ||
                event.detail > 1 ||
                view.compositionStarted ||
                !view.state.selection.main.empty
              )
                return false;
              // Hit-test the rendered label, not the nearest caret position in blank space.
              let href =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>("[data-note-link]")?.dataset.noteLink
                  : undefined;
              // Keep the explicit shortcut for source mode and unrendered URLs.
              if (!href && (event.metaKey || event.ctrlKey)) {
                const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                if (pos == null) return false;
                const line = view.state.doc.lineAt(pos);
                href = linkAt(line.text, pos - line.from);
              }
              if (!href) return false;
              let url: URL;
              try {
                url = new URL(href);
              } catch {
                return false;
              }
              if (url.protocol !== "https:" && url.protocol !== "http:") return false;
              event.preventDefault();
              const link = document.createElement("a");
              link.href = url.href;
              link.target = "_blank";
              link.rel = "noopener noreferrer";
              link.click();
              return true;
            },
          }),
          EditorView.contentAttributes.of({
            "aria-label": "Markdown本文",
            "aria-multiline": "true",
            spellcheck: "false",
          }),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet && update.state.selection.main.head !== absorbSpaceAt)
              absorbSpaceAt = null;
            // "「」" committed by the Japanese IME at a line start becomes a todo, like "[]".
            if (
              update.docChanged &&
              !update.view.compositionStarted &&
              update.transactions.some((transaction) =>
                transaction.isUserEvent("input.type.compose"),
              )
            )
              setTimeout(() => composedShortcut(update.view));
            if (
              update.docChanged &&
              !update.transactions.some((transaction) => transaction.annotation(externalChange))
            ) {
              const persist = update.transactions.some((tr) => tr.annotation(persistTask));
              const before = update.startState.doc;
              // Large notes cross the WebKit bridge as a splice, not a copy of the whole note.
              // Use a snapshot for disjoint Vim edits and non-normalized line separators.
              if (
                handlers.current.onPatch &&
                before.length >= 4096 &&
                update.state.lineBreak === "\n"
              ) {
                let count = 0,
                  from = 0,
                  to = 0,
                  insert = "";
                update.changes.iterChanges((start, end, _a, _b, added) => {
                  if (++count === 1) {
                    from = start;
                    to = end;
                    insert = added.toString();
                  }
                });
                if (count === 1 && !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(insert)) {
                  handlers.current.onPatch({ from, to, insert, length: before.length, persist });
                  return;
                }
              }
              synced.current = update.state.sliceDoc();
              handlers.current.onChange(synced.current, persist);
            }
          }),
        ],
      }),
    });
    editor.current = view;
    return () => {
      editor.current = null;
      // Images still uploading are no longer inserted anywhere.
      if (uploads.current.size) handlers.current.onUploading?.(false);
      view.destroy();
    };
  }, []);
  useLayoutEffect(() => {
    editor.current?.dispatch({
      effects: access.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
    if (!readOnly && pendingFocus.current) focusWhenEditable();
  }, [readOnly]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (view && keyboard.get(view.state) !== keyboardExtension) {
      view.dispatch({ effects: keyboard.reconfigure(keyboardExtension) });
    }
  }, [keyboardExtension]);
  useLayoutEffect(() => {
    editor.current?.dispatch({ effects: live.reconfigure(raw ? [] : liveExtensions) });
  }, [raw]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view || source === synced.current) return;
    synced.current = source;
    if (view.state.sliceDoc() === source) return;
    const incoming = view.state.toText(source);
    const next = incoming.toString();
    const previous = view.state.doc.toString();
    let from = 0,
      end = previous.length,
      nextEnd = next.length;
    while (from < end && from < nextEnd && previous[from] === next[from]) from++;
    while (end > from && nextEnd > from && previous[end - 1] === next[nextEnd - 1]) {
      end--;
      nextEnd--;
    }
    view.dispatch({
      changes: { from, to: end, insert: incoming.slice(from, nextEnd) },
      annotations: externalChange.of(true),
    });
  }, [source]);
  useLayoutEffect(() => {
    const view = editor.current;
    if (view && focusAt != null) {
      // focusAt is an offset in the saved string, where a CRLF occupies two code units.
      const anchor = view.state.toText(source.slice(0, focusAt)).length;
      view.dispatch({ selection: { anchor: Math.min(anchor, view.state.doc.length) } });
      focusWhenEditable();
    }
  }, [focusAt]);
  return <article ref={root} className="note document-editor" aria-label="ノート" />;
}
