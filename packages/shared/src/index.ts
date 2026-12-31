import { rankResults } from "./search.ts";

export type Folder = { id: string; name: string };
export const memoFolder = { id: "root", name: "メモ" } as const;
export type Folders = {
  folders: Folder[];
  assignments: Record<string, string>;
  // Older notebooks show メモ for notes without a folder assignment.
  memoHidden?: boolean;
};
export type FolderChange =
  | { type: "create"; name: string }
  | { type: "rename"; id: string; name: string; previous: string }
  | { type: "delete"; id: string; previous: string }
  | { type: "move"; id: string; folder: string; previous: string };
export const emptyFolders = (): Folders => ({ folders: [], assignments: {} });
export const inFolder = (state: Folders, id: string, folder?: string) =>
  !folder || (state.assignments[id] ?? "root") === folder;
export type Summary = { id: string; title: string; pinned?: boolean };
export type Document = Summary & { markdown: string; sha: string };
export type Page<T> = { items: T[]; next: number | null };
export type SearchResult = Summary & { snippet: string; rank: number };
export type PinState = { id: string; pinned: boolean };
export { matchDocument, normalizeSearch, rankResults, searchTerms } from "./search.ts";
export const titleOf = (markdown: string) =>
  /^#\s+(.+?)\s*$/.exec(markdown.split("\n", 1)[0] ?? "")?.[1]?.trim() || "";
export const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const imagePath = new RegExp("^\\.\\./assets/(" + uuid + "\\.(?:png|jpg|webp))$");
export {
  breakBeforeHeading,
  caretBelowTitle,
  closeFence,
  codeIndent,
  continueList,
  deleteMarker,
  deleteToMarker,
  joinNextItem,
  softBreak,
  findMatch,
  headingCaret,
  indentItem,
  insertLink,
  linkAt,
  markerEnd,
  moveLines,
  pasteLink,
  renumberAfter,
  shortcutHelp,
  insertTaskAfter,
  removeTask,
  renameTask,
  spliceText,
  toggleTask,
  todoShortcut,
  toggleTaskAt,
  wrapOnType,
  wrapSelection,
} from "./edit.ts";
export type { Span } from "./edit.ts";
export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** An image upload that has not finished by then is abandoned, so nothing waits for it forever. */
export const attachTimeout = 60_000;
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function client(
  origin: string,
  headers: Record<string, string> = {},
  send: typeof fetch = fetch,
) {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    return (await exchange<T>(path, init)).data;
  }
  async function exchange<T>(
    path: string,
    init?: RequestInit,
  ): Promise<{ data: T; res: Response }> {
    const requestHeaders = new Headers(headers);
    new Headers(init?.headers).forEach((value, key) => requestHeaders.set(key, value));
    const res = await send(origin + "/api/" + path, {
      ...init,
      redirect: "error",
      headers: requestHeaders,
    });
    if (res.status === 304) {
      init?.signal?.throwIfAborted();
      return { data: undefined as T, res };
    }
    const data = await res.json().catch(() => null);
    init?.signal?.throwIfAborted();
    if (!res.ok || !data)
      throw new ApiError(
        res.status,
        data?.error || "Request failed (" + res.status + "). Check your Access session.",
      );
    return { data, res };
  }
  async function* readPages<T>(
    path: string,
    signal?: AbortSignal,
    seen?: { etag?: string },
  ): AsyncGenerator<T[]> {
    let cursor = 0;
    while (true) {
      signal?.throwIfAborted();
      const ask = cursor === 0 && seen?.etag ? { "If-None-Match": seen.etag } : undefined;
      const init: RequestInit = {};
      if (signal) init.signal = signal;
      if (ask) init.headers = ask;
      const { data: page, res } = await exchange<Page<T>>(
        path + (path.includes("?") ? "&" : "?") + "cursor=" + cursor,
        init,
      );
      if (seen) {
        if (cursor === 0) {
          const etag = res.headers.get("ETag");
          if (etag === null) delete seen.etag;
          else seen.etag = etag;
        } else delete seen.etag;
      }
      // 304: the caller's list is still current.
      if (res.status === 304 && ask) return;
      if (
        !Array.isArray(page.items) ||
        (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= cursor))
      )
        throw new Error("Invalid document page.");
      yield page.items;
      if (page.next === null) return;
      cursor = page.next;
    }
  }
  /**
   * Title pages. Pass `seen` with the ETag of a previously complete list: an unchanged list yields
   * nothing and keeps the ETag; otherwise `seen.etag` becomes the new list's validator (if any).
   */
  const pages = (signal?: AbortSignal, seen?: { etag?: string }) =>
    readPages<Summary>("docs", signal, seen);
  return {
    pages,
    async list(signal?: AbortSignal): Promise<Summary[]> {
      const docs = new Map<string, Summary>();
      for await (const page of pages(signal)) for (const doc of page) docs.set(doc.id, doc);
      return [...docs.values()].sort(
        (a, b) =>
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.title.localeCompare(b.title),
      );
    },
    async search(
      query: string,
      signal?: AbortSignal,
      onPage?: (items: SearchResult[]) => void,
      folder?: string,
    ) {
      let items: SearchResult[] = [];
      for await (const page of readPages<SearchResult>(
        "search?q=" +
          encodeURIComponent(query) +
          (folder ? "&folder=" + encodeURIComponent(folder) : ""),
        signal,
      )) {
        const merged = new Map([...items, ...page].map((item) => [item.id, item]));
        items = rankResults([...merged.values()]);
        onPage?.(items);
      }
      return { items };
    },
    get: (id: string, signal?: AbortSignal) =>
      request<Document>("docs/" + encodeURIComponent(id), signal ? { signal } : undefined),
    /**
     * `keepalive` lets a save started while the page is being hidden or closed finish. Browsers
     * reject keepalive bodies over 64 KiB, so larger documents fall back to an ordinary request.
     */
    save(
      markdown: string,
      base?: Pick<Document, "id" | "sha">,
      options: { keepalive?: boolean; folder?: string | undefined } = {},
    ) {
      const body = JSON.stringify({
        markdown,
        sha: base?.sha,
        folder: base ? undefined : options.folder,
      });
      const keepalive = options.keepalive && new TextEncoder().encode(body).length <= 60 * 1024;
      return request<Document>(base ? "docs/" + encodeURIComponent(base.id) : "docs", {
        method: base ? "PUT" : "POST",
        headers: { "Content-Type": "application/json", "X-Descartes-Write": "1" },
        body,
        ...(keepalive ? { keepalive: true } : {}),
      });
    },
    /**
     * Rejects with a `TimeoutError` after `attachTimeout`, or with the reason of `signal`. The timer
     * is a plain timeout (not `AbortSignal.timeout`) so that tests can control it.
     */
    async attach(file: File, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException("Image upload timed out.", "TimeoutError")),
        attachTimeout,
      );
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        return await request<{ path: string }>("assets", {
          method: "POST",
          headers: { "X-Descartes-Write": "1" },
          body: file,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    },
    remove: ({ id, sha }: Pick<Document, "id" | "sha">) =>
      request<{ deleted: true }>("docs/" + encodeURIComponent(id), {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "X-Descartes-Write": "1" },
        body: JSON.stringify({ sha }),
      }),
    folders: () => request<Folders>("folders"),
    changeFolder: (change: FolderChange) =>
      request<Folders>("folders", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Descartes-Write": "1" },
        body: JSON.stringify(change),
      }),
    pin: (id: string, pinned: boolean) =>
      request<PinState>("docs/" + encodeURIComponent(id) + "/pin", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Descartes-Write": "1" },
        body: JSON.stringify({ pinned }),
      }),
  };
}
