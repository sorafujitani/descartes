type Message =
  | { type: "ready" }
  | { type: "save" }
  | { type: "vim-mode"; mode: string }
  | { type: "change"; revision: number; markdown: string; persist: boolean }
  | { type: "vim-error" }
  | {
      type: "change";
      revision: number;
      from: number;
      to: number;
      insert: string;
      length: number;
      persist: boolean;
    }
  | { type: "found"; found: boolean };

declare global {
  interface Window {
    webkit?: { messageHandlers?: { descartes?: { postMessage(message: Message): void } } };
  }
}
export const post = (message: Message) =>
  window.webkit?.messageHandlers?.descartes?.postMessage(message);
