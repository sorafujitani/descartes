import { EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { CodeMirror, getCM, vim } from "@replit/codemirror-vim";
import { revealModalSyntax } from "./live-markdown";
import { post } from "./native-message";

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
export const vimKeyboard = [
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
