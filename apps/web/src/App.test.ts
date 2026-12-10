// @vitest-environment jsdom
import { afterEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { client, type Document } from "@descartes/shared";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { App, autosaveTiming } from "./App";
import { NotePalette, recentNotes } from "./NotePalette";
import { cacheNote, cachedNote } from "./noteCache";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has no layout API. Geometry is asserted separately by the real Chromium Storybook suite.
if (!Range.prototype.getClientRects)
  Object.defineProperties(Range.prototype, {
    getClientRects: { value: () => Object.assign([], { item: () => null }), configurable: true },
    getBoundingClientRect: { value: () => new DOMRect(), configurable: true },
  });
let root: Root | undefined;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  root = undefined;
  localStorage.clear();
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function mount(element: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
}
function button(label: string) {
  const node = [...host.querySelectorAll("button")].find(
    (node) => node.textContent === label || node.getAttribute("aria-label") === label,
  );
  assert.ok(node, `Missing button: ${label}`);
  return node;
}
async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}
/** ⌘S: there is no save button; autosave runs after a pause and ⌘S saves at once. */
async function saveNow() {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
  });
}
async function input(node: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    const proto =
      node instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function editor() {
  const element = host.querySelector<HTMLElement>('.cm-content[aria-label="Markdown本文"]');
  assert.ok(element, "one unified document editor is present");
  const view = EditorView.findFromDOM(element);
  assert.ok(view);
  return view;
}
async function inputDocument(value: string) {
  await act(async () => {
    const view = editor();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}
const saved: Document = {
  id: "00000000-0000-0000-0000-000000000001",
  title: "Draft",
  markdown: "# Draft",
  sha: "1".repeat(40),
};

test("selected document opens without waiting for the title index", async () => {
  const list = deferred<Response>();
  const api = client("https://app.test", {}, async (url) =>
    String(url).includes("?cursor=") ? list.promise : Response.json(saved),
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.doc.toString(), saved.markdown);
  assert.equal(host.querySelectorAll('[role="textbox"][aria-label="Markdown本文"]').length, 1);
  assert.equal(host.querySelector('[aria-label="項目を追加"], [aria-label="本文を追加"]'), null);
  // Loading the list shows no status text (the note itself is already editable).
  assert.equal(host.querySelector('[role="status"]'), null);
  await act(async () => {
    list.resolve(Response.json({ items: [], next: null }));
  });
});

test("checking a task stays on the note and saves without a mode switch", async () => {
  const requests: Request[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const req = new Request(String(url), init);
    if (req.method === "PUT") {
      requests.push(req);
      return Response.json({ ...saved, markdown: "# Draft\n- [x] a", sha: "2".repeat(40) });
    }
    return Response.json({ ...saved, markdown: "# Draft\n- [ ] a" });
  });
  await mount(createElement(App, { api, initialId: saved.id }));
  const box = host.querySelector<HTMLInputElement>('.note input[type="checkbox"]')!;
  await act(async () => {
    box.click();
  });
  assert.equal(host.querySelector("textarea"), null);
  assert.equal(box.checked, true);
  assert.equal(requests.length, 1);
  assert.equal((await requests[0].json()).markdown, "# Draft\n- [x] a");
});

test("saving allows typing, preserves later edits, uses the acknowledged SHA, and prevents duplicate POSTs", async () => {
  const gate = deferred<Response>();
  const requests: Request[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const req = new Request(String(url), init);
    if (req.method === "GET") return Response.json({ items: [], next: null });
    requests.push(req);
    if (requests.length === 1) return gate.promise;
    return Response.json({ ...saved, markdown: "# Draft\nLater", sha: "2".repeat(40) });
  });
  await mount(createElement(App, { api, initialId: null }));
  await click("新規ノート");
  await inputDocument(saved.markdown);
  await act(async () => {
    for (let i = 0; i < 2; i++)
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }),
      );
  });
  assert.equal(requests.length, 1);
  assert.equal(editor().state.readOnly, false);
  await inputDocument("# Draft\nLater");
  await act(async () => {
    gate.resolve(Response.json(saved));
  });
  assert.equal(editor().state.doc.toString(), "# Draft\nLater");
  assert.equal(host.querySelector('[role="status"]'), null);
  await saveNow();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, "PUT");
  assert.equal(new URL(requests[1].url).pathname, "/api/docs/" + saved.id);
  assert.deepEqual(await requests[1].json(), { markdown: "# Draft\nLater", sha: saved.sha });
});

test("a conflict never clears the draft and the editor can retry", async () => {
  const api = client("https://app.test", {}, async (_url, init) =>
    init?.method === "POST"
      ? Response.json({ error: "保存が競合しました" }, { status: 409 })
      : Response.json({ items: [], next: null }),
  );
  await mount(createElement(App, { api, initialId: null }));
  await click("新規ノート");
  await inputDocument("# Unsaved\n本文");
  await saveNow();
  assert.equal(editor().state.doc.toString(), "# Unsaved\n本文");
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /競合/);
});

test("a late title page cannot replace a locally saved title", async () => {
  const list = deferred<Response>();
  const api = client("https://app.test", {}, async (_url, init) =>
    init?.method === "POST" ? Response.json(saved) : list.promise,
  );
  await mount(createElement(App, { api, initialId: null }));
  await click("新規ノート");
  await inputDocument(saved.markdown);
  await saveNow();
  await act(async () => {
    list.resolve(Response.json({ items: [{ id: saved.id, title: "Old title" }], next: null }));
  });
  await click("ノート一覧");
  const palette = host.querySelector(".palette")!;
  assert.match(palette.textContent!, /Draft/);
  assert.equal(palette.textContent!.includes("Old title"), false);
});

test("rapid task changes serialize writes using the latest acknowledged SHA", async () => {
  const first = deferred<Response>();
  const requests: Request[] = [];
  const original = { ...saved, markdown: "# Draft\n- [ ] a\n- [ ] b" };
  const latest = "# Draft\n- [x] a\n- [x] b";
  const api = client("https://app.test", {}, async (url, init) => {
    const request = new Request(String(url), init);
    if (request.method === "GET")
      return Response.json(String(url).includes("?cursor=") ? { items: [], next: null } : original);
    requests.push(request);
    return requests.length === 1
      ? first.promise
      : Response.json({ ...original, markdown: latest, sha: "3".repeat(40) });
  });
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    const boxes = host.querySelectorAll<HTMLInputElement>('.note input[type="checkbox"]');
    boxes[0].click();
    boxes[1].click();
  });
  assert.equal(requests.length, 1);
  assert.equal(editor().state.readOnly, false);
  assert.equal(editor().state.sliceDoc(), latest);
  await act(async () => {
    first.resolve(
      Response.json({ ...original, markdown: "# Draft\n- [x] a\n- [ ] b", sha: "2".repeat(40) }),
    );
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(await requests[1].json(), { markdown: latest, sha: "2".repeat(40) });
  assert.equal(editor().state.sliceDoc(), latest);
});

test("live task editing preserves CRLF and full-document formatting", async () => {
  const markdown = "# Draft\r\n\r\n- [ ] a\r\n\r\n```md\r\n- [ ] literal\r\n```\r\n\r\n日本語 😀";
  const requests: Request[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const request = new Request(String(url), init);
    if (request.method === "GET")
      return Response.json(
        String(url).includes("?cursor=") ? { items: [], next: null } : { ...saved, markdown },
      );
    requests.push(request);
    return Response.json({
      ...saved,
      markdown: markdown.replace("- [ ] a", "- [x] a"),
      sha: "2".repeat(40),
    });
  });
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.sliceDoc(), markdown);
  assert.equal(host.querySelectorAll('.note input[type="checkbox"]').length, 1);
  await act(async () => {
    host.querySelector<HTMLInputElement>('.note input[type="checkbox"]')!.click();
  });
  assert.equal((await requests[0].json()).markdown, markdown.replace("- [ ] a", "- [x] a"));
});

test("full-text search debounces input and ignores a stale response even when transport ignores abort", async () => {
  vi.useFakeTimers();
  const searches: {
    query: string;
    response: ReturnType<typeof deferred<Response>>;
    signal?: AbortSignal | null;
  }[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const response = deferred<Response>();
    searches.push({
      query: new URL(String(url)).searchParams.get("q")!,
      response,
      signal: init?.signal,
    });
    return response.promise;
  });
  await mount(
    createElement(NotePalette, {
      api,
      docs: [],
      open: true,
      loading: false,
      error: "",
      onClose() {},
      onSelect() {},
    }),
  );
  await act(async () => {
    host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  const field = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  await input(field, "old");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  await input(field, "new");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  assert.deepEqual(
    searches.map((search) => search.query),
    ["old", "new"],
  );
  assert.equal(searches[0].signal?.aborted, true);
  await act(async () => {
    searches[1].response.resolve(
      Response.json({
        items: [{ id: "new", title: "New match", snippet: "body", rank: 1 }],
        next: null,
      }),
    );
  });
  await act(async () => {
    searches[0].response.resolve(
      Response.json({
        items: [{ id: "old", title: "Stale match", snippet: "", rank: 1 }],
        next: null,
      }),
    );
  });
  assert.match(host.textContent!, /New match/);
  assert.doesNotMatch(host.textContent!, /Stale match/);
});

function fakeTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function recordingApi(
  respond?: (
    request: Request,
    body: { markdown: string; sha?: string },
  ) => Response | Promise<Response>,
) {
  const writes: { request: Request; body: { markdown: string; sha?: string } }[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const request = new Request(String(url), init);
    if (request.method === "GET")
      return Response.json(String(url).includes("?cursor=") ? { items: [], next: null } : saved);
    const body = await request.clone().json();
    writes.push({ request, body });
    return (
      (await respond?.(request, body)) ??
      Response.json({
        ...saved,
        markdown: body.markdown,
        sha: String(writes.length + 1).repeat(40),
      })
    );
  });
  return { api, writes };
}

test("typing autosaves once after a pause, coalescing every keystroke into one commit", async () => {
  fakeTimers();
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: saved.id }));
  for (const text of ["# Draft\na", "# Draft\nab", "# Draft\nabc"]) {
    await inputDocument(text);
    await advance(1_000);
  }
  assert.equal(writes.length, 0);
  assert.equal(host.querySelector('[role="status"]'), null, "no 'unsaved' status text");
  await advance(autosaveTiming.idle);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].request.method, "PUT");
  assert.deepEqual(writes[0].body, { markdown: "# Draft\nabc", sha: saved.sha });
  await advance(autosaveTiming.max * 2);
  assert.equal(writes.length, 1, "a saved note is not written again");
});

test("continuous typing is still saved at the maximum interval", async () => {
  fakeTimers();
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: saved.id }));
  let body = "# Draft\n";
  for (let elapsed = 0; elapsed < autosaveTiming.max; elapsed += 1_000) {
    body += "x";
    await inputDocument(body);
    await advance(1_000);
  }
  assert.equal(writes.length, 1);
  assert.ok(writes[0].body.markdown.length > "# Draft\n".length);
  assert.equal(editor().state.readOnly, false, "autosave never blocks typing");
});

test("an untitled draft is not autosaved", async () => {
  fakeTimers();
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: null }));
  await click("新規ノート");
  await inputDocument("# \n本文だけ");
  await advance(autosaveTiming.max * 2);
  assert.equal(writes.length, 0);
  // The empty title line asks for a title instead of a status message.
  assert.ok(host.querySelector(".cm-title-placeholder"));
});

test("a conflict stops autosave until an explicit save", async () => {
  fakeTimers();
  let conflict = true;
  const { api, writes } = recordingApi(() =>
    conflict ? Response.json({ error: "保存が競合しました" }, { status: 409 }) : undefined!,
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nlocal");
  await advance(autosaveTiming.idle);
  assert.equal(writes.length, 1);
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /競合/);
  await inputDocument("# Draft\nlocal more");
  await advance(autosaveTiming.max * 2);
  assert.equal(writes.length, 1, "autosave does not retry a conflict");
  assert.equal(editor().state.sliceDoc(), "# Draft\nlocal more");
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /自動保存を止めています/);
  conflict = false;
  await saveNow();
  assert.equal(writes.length, 2);
  assert.equal(host.querySelector('[role="alert"]'), null);
  await inputDocument("# Draft\nresumed");
  await advance(autosaveTiming.idle);
  assert.equal(writes.length, 3, "autosave resumes after a successful save");
});

test("a failed autosave is retried later", async () => {
  fakeTimers();
  let down = true;
  const { api, writes } = recordingApi(() =>
    down ? Response.json({ error: "unavailable" }, { status: 503 }) : undefined!,
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nretry");
  await advance(autosaveTiming.idle);
  assert.equal(writes.length, 1);
  down = false;
  await advance(autosaveTiming.retry);
  assert.equal(writes.length, 2);
});

test("switching documents saves first instead of asking to discard", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nunsaved");
  await click("新規ノート");
  assert.equal(confirm.mock.calls.length, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.markdown, "# Draft\nunsaved");
  assert.equal(editor().state.sliceDoc(), "# ");
  confirm.mockRestore();
});

test("hiding the page saves immediately with a keepalive request", async () => {
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nbackground");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  visibility.mockRestore();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].request.keepalive, true);
  assert.equal(writes[0].body.markdown, "# Draft\nbackground");
});

test("the last title list is shown at once and an unchanged list is revalidated with its ETag", async () => {
  localStorage.setItem(
    "noteList",
    JSON.stringify({ etag: '"v1"', docs: [{ id: saved.id, title: "Cached title" }] }),
  );
  const list = deferred<Response>();
  const conditions: (string | null)[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    if (!String(url).includes("?cursor=")) return Response.json(saved);
    conditions.push(new Headers(init?.headers).get("If-None-Match"));
    return list.promise;
  });
  await mount(createElement(App, { api, initialId: null }));
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true }));
  });
  assert.match(host.querySelector(".palette-list")!.textContent!, /Cached title/);
  assert.deepEqual(conditions, ['"v1"']);
  await act(async () => {
    list.resolve(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
  });
  assert.match(host.querySelector(".palette-list")!.textContent!, /Cached title/);
  assert.equal(JSON.parse(localStorage.getItem("noteList")!).etag, '"v1"');
});

test("the highlighted note is read before it is chosen and opens without another request", async () => {
  fakeTimers();
  const other: Document = {
    ...saved,
    id: "00000000-0000-0000-0000-000000000002",
    title: "Other",
    markdown: "# Other",
  };
  const reads: string[] = [];
  const api = client("https://app.test", {}, async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/docs")
      return Response.json({ items: [{ id: other.id, title: other.title }], next: null });
    reads.push(path);
    return Response.json(other);
  });
  await mount(createElement(App, { api, initialId: null }));
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true }));
  });
  await advance(150);
  assert.deepEqual(reads, ["/api/docs/" + other.id]);
  assert.equal(cachedNote(other.id), undefined, "a highlighted note does not evict opened ones");
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.palette-list button[data-index="0"]')!.click();
  });
  await advance(0);
  assert.equal(editor().state.doc.toString(), other.markdown);
  assert.equal(reads.length, 1);
  assert.deepEqual(cachedNote(other.id), other, "opening the note keeps it on the device");
});

test("the touch toolbar nests and un-nests the list item at the caret and keeps the editor focused", async () => {
  const note = { ...saved, markdown: "# Draft\n- a\n- b" };
  const api = client("https://app.test", {}, async (url) =>
    String(url).includes("?cursor=")
      ? Response.json({ items: [], next: null })
      : Response.json(note),
  );
  await mount(createElement(App, { api, initialId: note.id }));
  await act(async () => {
    const view = editor();
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  });
  const indent = button("インデント");
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  indent.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  await click("インデント");
  assert.equal(editor().state.doc.toString(), "# Draft\n- a\n  - b");
  await click("インデントを戻す");
  assert.equal(editor().state.doc.toString(), "# Draft\n- a\n- b");
  // Outside a list there is nothing to nest; the text is unchanged.
  await act(async () => {
    editor().dispatch({ selection: { anchor: 3 } });
  });
  await click("インデント");
  assert.equal(editor().state.doc.toString(), "# Draft\n- a\n- b");
});

/** A server whose note reads wait for `read`; saves are answered by `respond` or acknowledged. */
function deviceCopyApi(
  read: Promise<Response>,
  respond?: (body: { markdown: string; sha?: string }) => Response | undefined,
) {
  const reads: string[] = [];
  const writes: { method: string; body: { markdown: string; sha?: string } }[] = [];
  const requests: Request[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const request = new Request(String(url), init);
    if (request.method === "GET") {
      if (String(url).includes("?cursor=")) return Response.json({ items: [], next: null });
      reads.push(new URL(request.url).pathname);
      return read;
    }
    requests.push(request);
    const body = await request.clone().json();
    writes.push({ method: request.method, body });
    return (
      respond?.(body) ??
      Response.json({
        id: saved.id,
        title: "Draft",
        markdown: body.markdown,
        sha: String(writes.length + 1).repeat(40),
      })
    );
  });
  return { api, reads, writes, requests };
}

test("a note kept on the device opens at once and saves only after the server confirms it", async () => {
  cacheNote(saved);
  const read = deferred<Response>();
  const { api, reads, writes } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.sliceDoc(), saved.markdown);
  assert.equal(editor().state.readOnly, false);
  assert.deepEqual(reads, ["/api/docs/" + saved.id]);
  await inputDocument("# Draft\nbefore confirmation");
  await saveNow();
  assert.equal(writes.length, 0, "the cached SHA is not used before it is confirmed");
  const view = editor();
  await act(async () => {
    read.resolve(Response.json(saved));
  });
  assert.equal(editor(), view, "an unchanged note stays in the same editor");
  assert.deepEqual(writes, [
    { method: "PUT", body: { markdown: "# Draft\nbefore confirmation", sha: saved.sha } },
  ]);
  assert.equal(cachedNote(saved.id)?.markdown, "# Draft\nbefore confirmation");
});

test("a newer server version replaces an unedited device copy", async () => {
  cacheNote(saved);
  const newer = { ...saved, markdown: "# Draft\nfrom another device", sha: "2".repeat(40) };
  const read = deferred<Response>();
  const { api } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.sliceDoc(), saved.markdown);
  await act(async () => {
    read.resolve(Response.json(newer));
  });
  assert.equal(editor().state.sliceDoc(), newer.markdown);
  assert.equal(undo(editor()), false, "undo cannot return to the cached text");
  assert.deepEqual(cachedNote(saved.id), newer);
});

test("text typed on an outdated device copy is kept, autosave stops at once, and a save is checked against that copy", async () => {
  fakeTimers();
  cacheNote(saved);
  const newer = { ...saved, markdown: "# Draft\nfrom another device", sha: "2".repeat(40) };
  const read = deferred<Response>();
  // Like GitHub, the server accepts a write only on its current SHA.
  const { api, writes } = deviceCopyApi(read.promise, (body) =>
    body.sha === newer.sha
      ? undefined
      : Response.json({ error: "保存が競合しました" }, { status: 409 }),
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nlocal");
  await advance(autosaveTiming.idle);
  assert.equal(writes.length, 0, "autosave waits for the server's version");
  await act(async () => {
    read.resolve(Response.json(newer));
  });
  await advance(0);
  assert.equal(editor().state.sliceDoc(), "# Draft\nlocal");
  const alert = () => host.querySelector('[role="alert"]')!.textContent!;
  assert.match(alert(), /別の場所で更新されています/);
  assert.match(alert(), /自動保存を止めています/);
  assert.deepEqual(cachedNote(saved.id), newer, "reopening shows the newer version");
  await inputDocument("# Draft\nlocal more");
  await advance(autosaveTiming.max * 2);
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  assert.equal(writes.length, 0, "a save that would conflict is not sent");
  await saveNow();
  assert.deepEqual(
    writes.map((write) => write.body),
    [{ markdown: "# Draft\nlocal more", sha: saved.sha }],
  );
  assert.match(alert(), /競合/);
});

/** Leaves the page while a device copy is being checked, optionally while a ⌘S save waits for it. */
async function leaveWhileChecking(waiting: boolean) {
  cacheNote(saved);
  const read = deferred<Response>();
  const { api, writes, requests } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nleaving");
  if (waiting) {
    await saveNow();
    assert.equal(writes.length, 0, "the save waits for the check");
  }
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  assert.deepEqual(writes, [
    { method: "PUT", body: { markdown: "# Draft\nleaving", sha: saved.sha } },
  ]);
  assert.equal(requests[0].keepalive, true);
  await act(async () => {
    read.resolve(Response.json(saved));
  });
}

test("leaving the page saves a device copy at once with its cached SHA", () =>
  leaveWhileChecking(false));

test("leaving the page sends a save that waits for the device copy's check at once", () =>
  leaveWhileChecking(true));

test("a check of a device copy that never answers delays saves only briefly", async () => {
  fakeTimers();
  cacheNote(saved);
  const { api, writes, requests } = deviceCopyApi(new Promise<Response>(() => {}));
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nslow network");
  await advance(autosaveTiming.idle + autosaveTiming.verify - 1);
  assert.equal(writes.length, 0, "autosave waits for the check first");
  await advance(1);
  assert.deepEqual(writes, [
    { method: "PUT", body: { markdown: "# Draft\nslow network", sha: saved.sha } },
  ]);
  assert.equal(requests[0].keepalive, false);
  // Later saves, and switching notes, no longer wait for it.
  await inputDocument("# Draft\nslow network, more");
  await click("新規ノート");
  assert.deepEqual(writes[1]?.body, {
    markdown: "# Draft\nslow network, more",
    sha: "2".repeat(40),
  });
  assert.equal(editor().state.sliceDoc(), "# ");
});

test("a check answered after a save of the device copy changes neither the note nor the device copy", async () => {
  fakeTimers();
  cacheNote(saved);
  const read = deferred<Response>();
  const { api, writes } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nsaved first");
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  const acknowledged = { ...saved, markdown: "# Draft\nsaved first", sha: "2".repeat(40) };
  assert.deepEqual(cachedNote(saved.id), acknowledged);
  // An answer that predates the save, with an older version.
  await act(async () => {
    read.resolve(Response.json({ ...saved, markdown: "# Draft\nolder", sha: "9".repeat(40) }));
  });
  assert.equal(editor().state.sliceDoc(), "# Draft\nsaved first");
  assert.deepEqual(cachedNote(saved.id), acknowledged);
  assert.equal(host.querySelector('[role="alert"]'), null);
  await inputDocument("# Draft\nsaved first, then more");
  await advance(autosaveTiming.idle);
  assert.deepEqual(writes[1]?.body, {
    markdown: "# Draft\nsaved first, then more",
    sha: acknowledged.sha,
  });
});

test("a note deleted elsewhere is dropped from the device and from recent notes", async () => {
  cacheNote(saved);
  const { api } = deviceCopyApi(
    Promise.resolve(Response.json({ error: "Not found." }, { status: 404 })),
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.sliceDoc(), "# ");
  assert.equal(cachedNote(saved.id), undefined);
  assert.equal(recentNotes().includes(saved.id), false);
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /Not found/);
});

test("text typed into a note deleted elsewhere stays open and saves as a new note", async () => {
  cacheNote(saved);
  const read = deferred<Response>();
  const { api, writes } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nkeep me");
  await act(async () => {
    read.resolve(Response.json({ error: "Not found." }, { status: 404 }));
  });
  assert.equal(editor().state.sliceDoc(), "# Draft\nkeep me");
  assert.equal(cachedNote(saved.id), undefined);
  await saveNow();
  assert.deepEqual(writes, [{ method: "POST", body: { markdown: "# Draft\nkeep me" } }]);
});

test("switching to a note kept on the device saves the open note first and ignores a late answer", async () => {
  const other: Document = {
    id: "00000000-0000-0000-0000-000000000002",
    title: "Other",
    markdown: "# Other",
    sha: "2".repeat(40),
  };
  cacheNote(other);
  const read = deferred<Response>();
  const writes: { markdown: string; sha?: string }[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const request = new Request(String(url), init);
    const path = new URL(request.url).pathname;
    if (request.method !== "GET") {
      const body = await request.json();
      writes.push(body);
      return Response.json({ ...saved, markdown: body.markdown, sha: "3".repeat(40) });
    }
    if (path === "/api/docs")
      return Response.json({ items: [{ id: other.id, title: other.title }], next: null });
    return path.endsWith(other.id) ? read.promise : Response.json(saved);
  });
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument("# Draft\nunsaved");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true }));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.palette-list button[data-index="0"]')!.click();
  });
  assert.deepEqual(writes, [{ markdown: "# Draft\nunsaved", sha: saved.sha }]);
  assert.equal(editor().state.sliceDoc(), other.markdown);
  assert.equal(editor().state.readOnly, false);
  await click("新規ノート");
  await act(async () => {
    read.resolve(Response.json({ ...other, markdown: "# Other\nnewer", sha: "4".repeat(40) }));
  });
  assert.equal(editor().state.sliceDoc(), "# ");
});

test("the device cache keeps recent notes within its budget and ignores invalid data", async () => {
  const note = (n: number, markdown = "# Note " + n): Document => ({
    id: "00000000-0000-0000-0000-" + String(n).padStart(12, "0"),
    title: "Note " + n,
    markdown,
    sha: "a".repeat(40),
  });
  const stored = () =>
    Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key) =>
      key?.startsWith("note:"),
    ).length;
  for (let n = 1; n <= 25; n++) cacheNote(note(n));
  assert.equal(stored(), 20);
  assert.equal(cachedNote(note(5).id), undefined, "the least recently used notes are evicted");
  assert.deepEqual(cachedNote(note(6).id), note(6));
  // A note too large to keep also drops its older copy.
  cacheNote(note(25, "# Big\n" + "x".repeat(300_000)));
  assert.equal(cachedNote(note(25).id), undefined);
  localStorage.clear();
  const large = (n: number) => note(n, "# Large\n" + "x".repeat(120_000));
  for (let n = 1; n <= 10; n++) cacheNote(large(n));
  assert.equal(cachedNote(large(1).id), undefined, "the total size is bounded");
  assert.deepEqual(cachedNote(large(10).id), large(10));
  localStorage.clear();

  // Invalid stored data is never shown; the note waits for the server as without a copy.
  localStorage.setItem("noteCache", JSON.stringify([{ id: saved.id, size: 100 }]));
  localStorage.setItem("note:" + saved.id, JSON.stringify({ ...saved, sha: "not-a-sha" }));
  assert.equal(cachedNote(saved.id), undefined);
  localStorage.setItem("note:" + saved.id, JSON.stringify({ ...saved, id: note(2).id }));
  assert.equal(cachedNote(saved.id), undefined);
  localStorage.setItem("note:" + saved.id, "{");
  assert.equal(cachedNote(saved.id), undefined);
  localStorage.setItem("noteCache", "oops");
  localStorage.setItem("note:" + saved.id, JSON.stringify(saved));
  assert.equal(cachedNote(saved.id), undefined, "a copy missing from the index is not used");
  localStorage.setItem("note:" + saved.id, JSON.stringify({ ...saved, markdown: "# Bad" }));
  const read = deferred<Response>();
  const { api } = deviceCopyApi(read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  assert.equal(editor().state.readOnly, true);
  await act(async () => {
    read.resolve(Response.json(saved));
  });
  assert.equal(editor().state.sliceDoc(), saved.markdown);

  // A full or unavailable storage never breaks caching callers.
  localStorage.clear();
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  assert.doesNotThrow(() => cacheNote(saved));
  full.mockRestore();
  assert.equal(cachedNote(saved.id), undefined);
});
