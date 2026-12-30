// @vitest-environment jsdom
import { afterEach, test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { attachTimeout, client, type Document } from "@descartes/shared";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { App } from "./App";
import { autosaveTiming } from "./useAutosave";
import { uploadWait } from "./useNoteSession";
import { NotePalette } from "./NotePalette";
import { recentNotes } from "./recentNotes";
import { draftKeyForNote, newDraftKey, saveDraft } from "./draftCache";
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

test("a local draft is never applied to another note and restores only after choosing it", async () => {
  const other = {
    ...saved,
    id: "00000000-0000-0000-0000-000000000002",
    title: "Other",
    markdown: "# Other",
  };
  saveDraft(draftKeyForNote(saved.id), "# Draft\nlocal", saved);
  const api = client("https://app.test", {}, async (url) =>
    String(url).endsWith(saved.id) ? Response.json(saved) : Response.json(other),
  );
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await mount(createElement(App, { api, initialId: other.id }));
    assert.equal(editor().state.sliceDoc(), other.markdown);
    assert.equal(confirm.mock.calls.length, 0);
    await act(async () => root?.unmount());
    root = undefined;
    confirm.mockReturnValue(true);
    await mount(createElement(App, { api, initialId: saved.id }));
    assert.equal(editor().state.sliceDoc(), "# Draft\nlocal");
    assert.equal(confirm.mock.calls.length, 1);
  } finally {
    confirm.mockRestore();
  }
});

test("a new-note draft is recoverable with a choice and a saved draft is removed", async () => {
  const key = newDraftKey();
  saveDraft(key, "# Offline\nlocal");
  const { api, writes } = recordingApi();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await mount(createElement(App, { api, initialId: null }));
    assert.equal(editor().state.sliceDoc(), "# Offline\nlocal");
    await saveNow();
    assert.deepEqual(writes[0]?.body, { markdown: "# Offline\nlocal" });
    assert.equal(JSON.parse(localStorage.getItem("noteDrafts") ?? "[]").length, 0);
  } finally {
    confirm.mockRestore();
  }
});

test("recovering an outdated draft never writes over the newer server version", async () => {
  fakeTimers();
  const text = "# Draft\nold offline edits";
  saveDraft(draftKeyForNote(saved.id), text, saved);
  const newer = { ...saved, markdown: "# Draft\nnew", sha: "2".repeat(40) };
  const { api, writes } = deviceCopyApi(Promise.resolve(Response.json(newer)));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await mount(createElement(App, { api, initialId: saved.id }));
    assert.equal(editor().state.sliceDoc(), text);
    await advance(autosaveTiming.max);
    assert.equal(writes.length, 0);
    await saveNow();
    assert.deepEqual(writes, [{ method: "POST", body: { markdown: text } }]);
  } finally {
    confirm.mockRestore();
  }
});

test("page hide checkpoints the latest untitled text even before the throttle expires", async () => {
  fakeTimers();
  const { api, writes } = recordingApi();
  await mount(createElement(App, { api, initialId: null }));
  await inputDocument("# \n書きかけ");
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  assert.equal(JSON.parse(localStorage.getItem("noteDrafts") ?? "[]")[0]?.markdown, "# \n書きかけ");
  assert.equal(writes.length, 0);
});

test("page hide preserves an edit made before React can render it", async () => {
  fakeTimers();
  const { api } = recordingApi();
  await mount(createElement(App, { api, initialId: null }));
  await act(async () => {
    editor().dispatch({ changes: { from: 2, insert: "\nlast edit" } });
    window.dispatchEvent(new Event("pagehide"));
  });
  assert.equal(
    JSON.parse(localStorage.getItem("noteDrafts") ?? "[]")[0]?.markdown,
    "# \nlast edit",
  );
});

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

test("delete waits for a pending save and a slow list cannot restore the deleted title", async () => {
  const list = deferred<Response>();
  const save = deferred<Response>();
  const remove = vi.fn(async (_body: RequestInit["body"]) => Response.json({ deleted: true }));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  localStorage.setItem(
    "noteList",
    JSON.stringify({ docs: [{ id: saved.id, title: saved.title }] }),
  );
  const api = client("https://app.test", {}, async (url, init) => {
    if (init?.method === "PUT") return save.promise;
    if (init?.method === "DELETE") return remove(init.body);
    return String(url).includes("?cursor=") ? list.promise : Response.json(saved);
  });
  try {
    await mount(createElement(App, { api, initialId: saved.id }));
    await click("ノートを削除");
    assert.equal(remove.mock.calls.length, 0);
    assert.equal(editor().state.doc.toString(), saved.markdown);

    const markdown = "# Edited";
    await inputDocument(markdown);
    await saveNow();
    await inputDocument("# Unsaved");
    confirm.mockReturnValue(true);
    await click("ノートを削除");
    assert.match(confirm.mock.lastCall?.[0] ?? "", /保存されていない変更/);
    assert.equal(remove.mock.calls.length, 0);
    const sha = "2".repeat(40);
    await act(async () => save.resolve(Response.json({ ...saved, markdown, sha })));
    assert.deepEqual(remove.mock.calls, [[JSON.stringify({ sha })]]);
    assert.equal(editor().state.doc.toString(), "# ");
    assert.equal(new URLSearchParams(location.search).has("doc"), false);

    await act(async () =>
      list.resolve(Response.json({ items: [{ id: saved.id, title: saved.title }], next: null })),
    );
    await click("ノート一覧");
    assert.equal(host.textContent?.includes(saved.title), false);
    assert.deepEqual(JSON.parse(localStorage.getItem("noteList") ?? "null")?.docs, []);
    assert.deepEqual(JSON.parse(localStorage.getItem("recentNotes") ?? "null"), []);
  } finally {
    confirm.mockRestore();
  }
});

test("a rejected delete keeps the open note and its draft", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const api = client("https://app.test", {}, async (url, init) => {
    if (init?.method === "DELETE") return Response.json({ error: "Conflict" }, { status: 409 });
    return Response.json(String(url).includes("?cursor=") ? { items: [], next: null } : saved);
  });
  try {
    await mount(createElement(App, { api, initialId: saved.id }));
    await inputDocument("# Draft\nUnsaved");
    await click("ノートを削除");
    assert.equal(editor().state.doc.toString(), "# Draft\nUnsaved");
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Conflict/);
  } finally {
    confirm.mockRestore();
  }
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
  assert.equal((await requests[0]!.json()).markdown, "# Draft\n- [x] a");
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
  assert.equal(requests[1]!.method, "PUT");
  assert.equal(new URL(requests[1]!.url).pathname, "/api/docs/" + saved.id);
  assert.deepEqual(await requests[1]!.json(), { markdown: "# Draft\nLater", sha: saved.sha });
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
    boxes[0]!.click();
    boxes[1]!.click();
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
  assert.deepEqual(await requests[1]!.json(), { markdown: latest, sha: "2".repeat(40) });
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
  assert.equal((await requests[0]!.json()).markdown, markdown.replace("- [ ] a", "- [x] a"));
});

test("closing the switcher cancels a full-text search and reopening keeps only the mode", async () => {
  fakeTimers();
  const searches: AbortSignal[] = [];
  const response = deferred<Response>();
  const api = client("https://app.test", {}, async (url, init) => {
    if (String(url).includes("/api/search")) {
      searches.push(init!.signal!);
      return response.promise;
    }
    return Response.json({ items: [], next: null });
  });
  await mount(createElement(App, { api, initialId: null }));
  await click("ノート一覧");
  const field = () => host.querySelector<HTMLInputElement>('.palette input[type="search"]')!;
  await key(field(), { key: "Tab" });
  await input(field(), "unfinished");
  await advance(200);
  assert.equal(searches.length, 1);
  await key(field(), { key: "Escape" });
  assert.equal(searches[0]!.aborted, true);
  await click("ノート一覧");
  assert.equal(field().value, "");
  assert.equal(field().getAttribute("aria-label"), "本文も検索");
  await act(async () => {
    response.resolve(
      Response.json({ items: [{ id: "old", title: "Old result", rank: 1 }], next: null }),
    );
  });
  assert.doesNotMatch(host.textContent!, /Old result/);
});

test("full-text search debounces input and ignores a stale response even when transport ignores abort", async () => {
  vi.useFakeTimers();
  const searches: {
    query: string;
    response: ReturnType<typeof deferred<Response>>;
    signal?: AbortSignal | null | undefined;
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
  assert.equal(searches[0]!.signal?.aborted, true);
  await act(async () => {
    searches[1]!.response.resolve(
      Response.json({
        items: [{ id: "new", title: "New match", snippet: "body", rank: 1 }],
        next: null,
      }),
    );
  });
  await act(async () => {
    searches[0]!.response.resolve(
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
  assert.equal(writes[0]!.request.method, "PUT");
  assert.deepEqual(writes[0]!.body, { markdown: "# Draft\nabc", sha: saved.sha });
  await advance(autosaveTiming.max * 2);
  assert.equal(writes.length, 1, "a saved note is not written again");
});

test("leaving during a save protects an undo back to the old base", async () => {
  const pending = deferred<Response>();
  const edited = saved.markdown + " edit";
  const { api, writes } = recordingApi((_request, body) =>
    body.markdown === edited ? pending.promise : Response.json(saved),
  );
  await mount(createElement(App, { api, initialId: saved.id }));
  await inputDocument(edited);
  await saveNow();
  assert.equal(writes.length, 1);
  await act(async () => {
    undo(editor());
  });
  assert.equal(editor().state.sliceDoc(), saved.markdown);
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  assert.ok(leave.defaultPrevented);
  const sha = "2".repeat(40);
  await act(async () => {
    pending.resolve(Response.json({ ...saved, markdown: edited, sha }));
  });
  assert.deepEqual(writes[1]?.body, { markdown: saved.markdown, sha });
  assert.equal(writes[1]?.request.keepalive, true);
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
  assert.ok(writes[0]!.body.markdown.length > "# Draft\n".length);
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
  assert.equal(writes[0]!.body.markdown, "# Draft\nunsaved");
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
  assert.equal(writes[0]!.request.keepalive, true);
  assert.equal(writes[0]!.body.markdown, "# Draft\nbackground");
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
    if (path === "/api/folders") return Response.json({ folders: [], assignments: {} });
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

test("a discarded StrictMode check cannot replace a cached note or interrupt editing", async () => {
  cacheNote(saved);
  const reads = [deferred<Document>(), deferred<Document>()];
  const signals: (AbortSignal | undefined)[] = [];
  const { api } = recordingApi();
  api.get = (_id, signal) => {
    const read = reads[signals.length]!;
    signals.push(signal);
    return read.promise;
  };
  await mount(createElement(StrictMode, null, createElement(App, { api, initialId: saved.id })));
  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true);
  await act(async () => reads[1]!.resolve(saved));
  await inputDocument("# Working");
  await act(async () => reads[0]!.resolve({ ...saved, markdown: "# Stale", sha: "3".repeat(40) }));
  assert.equal(cachedNote(saved.id)?.markdown, saved.markdown);
  assert.equal(editor().state.sliceDoc(), "# Working");
  assert.equal(host.querySelector('[role="alert"]'), null);
});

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
  assert.equal(requests[0]!.keepalive, true);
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
  assert.equal(requests[0]!.keepalive, false);
  // Later saves, and switching notes, no longer wait for it.
  await inputDocument("# Draft\nslow network, more");
  await click("新規ノート");
  assert.deepEqual(writes[1]?.body, {
    markdown: "# Draft\nslow network, more",
    sha: "2".repeat(40),
  });
  assert.equal(editor().state.sliceDoc(), "# ");
});

test.each([200, 404])(
  "a late %i response cannot replace an acknowledged save on screen or on disk",
  async (status) => {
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
      read.resolve(
        status === 404
          ? Response.json({ error: "Not found." }, { status })
          : Response.json({ ...saved, markdown: "# Draft\nolder", sha: "9".repeat(40) }),
      );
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
  },
);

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

const asset = (n: number) => `../assets/00000000-0000-4000-8000-${String(n).padStart(12, "0")}.png`;
/**
 * A note server whose image uploads wait until the test answers them (or, as with fetch, until
 * their signal aborts). Reads of the note wait for `read` when it is given.
 */
function uploadApi(markdown: string, read?: Promise<Response>) {
  const uploads: { body: unknown; response: ReturnType<typeof deferred<Response>> }[] = [];
  const writes: { markdown: string; sha?: string }[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/assets") {
      const response = deferred<Response>();
      uploads.push({ body: init?.body, response });
      const signal = init?.signal;
      return Promise.race([
        response.promise,
        new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        ),
      ]);
    }
    if (read && path === "/api/docs/" + saved.id) return read;
    if (init?.method === "PUT" || init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      return Response.json({ ...saved, markdown: body.markdown, sha: "2".repeat(40) });
    }
    if (path === "/api/docs") return Response.json({ items: [], next: null });
    return Response.json({ ...saved, markdown });
  });
  return { api, uploads, writes };
}
function imageFile(name = "shot.png", size = 64) {
  return new File([new Uint8Array(size)], name, { type: "image/png" });
}
/** A paste into the note; jsdom has no DataTransfer, so the clipboard is a plain object. */
async function paste(files: File[], text = "") {
  await act(async () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const clipboardData = {
      files,
      items: [],
      types: files.length ? ["Files"] : ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    };
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    editor().contentDOM.dispatchEvent(event);
  });
}
const uploading = () => host.querySelectorAll(".cm-image-uploading").length;

test("a pasted image is inserted on its own line where the caret was, while editing goes on", async () => {
  const { api, uploads, writes } = uploadApi("# Draft\none\ntwo");
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: "# Draft\none".length } });
  });
  const file = imageFile();
  await paste([file]);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]!.body, file, "a small image is sent as it is");
  assert.equal(uploading(), 1);
  assert.equal(editor().state.readOnly, false, "uploading never blocks typing");
  // Text typed before and after that place meanwhile; a save made now has no placeholder.
  await act(async () => {
    const view = editor();
    view.dispatch({ changes: { from: "# Draft\n".length, insert: "zero " } });
    view.dispatch({
      changes: { from: view.state.doc.length, insert: " three" },
      selection: { anchor: view.state.doc.length + " three".length },
    });
  });
  await saveNow();
  assert.deepEqual(
    writes.map((write) => write.markdown),
    ["# Draft\nzero one\ntwo three"],
  );
  await act(async () => {
    uploads[0]!.response.resolve(Response.json({ path: asset(1) }));
  });
  assert.equal(editor().state.sliceDoc(), `# Draft\nzero one\n![画像](${asset(1)})\ntwo three`);
  assert.equal(uploading(), 0);
  assert.equal(editor().state.selection.main.head, editor().state.doc.length, "the caret stays");
  await saveNow();
  assert.equal(writes.at(-1)?.markdown, `# Draft\nzero one\n![画像](${asset(1)})\ntwo three`);
  // The image is one undo step.
  await act(async () => {
    undo(editor());
  });
  assert.equal(editor().state.sliceDoc(), "# Draft\nzero one\ntwo three");
});

test("chosen images are uploaded one by one and inserted in order below the caret", async () => {
  const { api, uploads } = uploadApi("# Draft\nend");
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: editor().state.doc.length } });
  });
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  assert.equal(input.multiple, true);
  await act(async () => {
    Object.defineProperty(input, "files", { value: [imageFile("a.png"), imageFile("b.png")] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  assert.equal(uploads.length, 1, "one upload at a time");
  await act(async () => {
    uploads[0]!.response.resolve(Response.json({ path: asset(1) }));
  });
  assert.equal(uploads.length, 2);
  assert.equal(uploading(), 1);
  await act(async () => {
    uploads[1]!.response.resolve(Response.json({ path: asset(2) }));
  });
  const text = `# Draft\nend\n![画像](${asset(1)})\n![画像](${asset(2)})\n`;
  assert.equal(editor().state.sliceDoc(), text);
  assert.equal(editor().state.selection.main.head, text.length, "typing continues below");
  assert.equal(uploading(), 0);
});

test("a failed upload removes its placeholder and shows why", async () => {
  const { api, uploads } = uploadApi("# Draft\nbody");
  await mount(createElement(App, { api, initialId: saved.id }));
  await paste([imageFile()]);
  assert.equal(uploading(), 1);
  await act(async () => {
    uploads[0]!.response.resolve(
      Response.json({ error: "PNG、JPEG、WebPの画像を選んでください。" }, { status: 415 }),
    );
  });
  assert.equal(uploading(), 0);
  assert.equal(editor().state.sliceDoc(), "# Draft\nbody");
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /PNG、JPEG、WebP/);
  // An image still too large after preparing is not sent.
  await paste([imageFile("large.png", 4 * 1024 * 1024 + 1)]);
  assert.equal(uploads.length, 1);
  assert.equal(uploading(), 0);
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /4 MiB以下/);
});

test("copied text is pasted as text even when the clipboard also has a picture", async () => {
  const { api, uploads } = uploadApi("# Draft\n");
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: editor().state.doc.length } });
  });
  await paste([imageFile()], "a\tb");
  assert.equal(uploads.length, 0);
  assert.equal(editor().state.sliceDoc(), "# Draft\na\tb");
});

test("switching notes inserts and saves an image still uploading first", async () => {
  const { api, uploads, writes } = uploadApi("# Draft\nbody");
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: editor().state.doc.length } });
  });
  await paste([imageFile()]);
  await click("新規ノート");
  assert.equal(writes.length, 0);
  assert.equal(editor().state.sliceDoc(), "# Draft\nbody");
  await act(async () => {
    uploads[0]!.response.resolve(Response.json({ path: asset(1) }));
  });
  await act(async () => {});
  assert.deepEqual(
    writes.map((write) => write.markdown),
    [`# Draft\nbody\n![画像](${asset(1)})\n`],
  );
  assert.equal(editor().state.sliceDoc(), "# ");
});

test("closing the page while an image is uploading into an unedited note asks first", async () => {
  const { api, uploads } = uploadApi("# Draft\nbody");
  await mount(createElement(App, { api, initialId: saved.id }));
  const close = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(close(), false);
  await paste([imageFile()]);
  assert.equal(editor().state.sliceDoc(), "# Draft\nbody", "the note itself is unedited");
  assert.equal(close(), true, "the image is not in the note yet");
  await act(async () => {
    uploads[0]!.response.resolve(Response.json({ error: "Too large." }, { status: 413 }));
  });
  assert.equal(close(), false);
});

test("an upload that never finishes is abandoned, so switching notes goes on", async () => {
  fakeTimers();
  const { api, uploads, writes } = uploadApi("# Draft\nbody");
  await mount(createElement(App, { api, initialId: saved.id }));
  await paste([imageFile()]);
  await click("新規ノート");
  await advance(attachTimeout - 1);
  assert.equal(editor().state.sliceDoc(), "# Draft\nbody", "switching waits for the image");
  await advance(1);
  assert.equal(uploads.length, 1);
  assert.equal(writes.length, 0);
  assert.equal(editor().state.sliceDoc(), "# ");
  assert.match(host.querySelector('[role="alert"]')!.textContent!, /時間がかかりすぎた/);
});

test("switching notes waits a bounded time for images and then asks before dropping one", async () => {
  fakeTimers();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { api, uploads, writes } = uploadApi("# Draft\nbody");
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: editor().state.doc.length } });
  });
  await paste([imageFile("a.png"), imageFile("b.png")]);
  await click("新規ノート");
  // Each image may take almost the whole timeout; the second is still uploading after the wait.
  await advance(attachTimeout - 1_000);
  await act(async () => {
    uploads[0]!.response.resolve(Response.json({ path: asset(1) }));
  });
  await advance(uploadWait - attachTimeout + 1_000);
  assert.equal(confirm.mock.calls.length, 1);
  assert.deepEqual(
    writes.map((write) => write.markdown),
    [`# Draft\nbody\n![画像](${asset(1)})\n`],
    "the image already uploaded is saved",
  );
  assert.equal(editor().state.sliceDoc(), `# Draft\nbody\n![画像](${asset(1)})\n`);
  assert.equal(uploading(), 1, "declining keeps the note and its upload");
  assert.equal(editor().state.readOnly, false);
  await act(async () => {
    uploads[1]!.response.resolve(Response.json({ path: asset(2) }));
  });
  assert.equal(
    editor().state.sliceDoc(),
    `# Draft\nbody\n![画像](${asset(1)})\n![画像](${asset(2)})\n`,
  );
  confirm.mockRestore();
});

/** A newer version of a device copy arrives while an image is being uploaded into it. */
async function uploadWhileChecking(uploaded: boolean) {
  cacheNote(saved);
  const newer = { ...saved, markdown: "# Draft\nfrom another device", sha: "2".repeat(40) };
  const read = deferred<Response>();
  const { api, uploads } = uploadApi(saved.markdown, read.promise);
  await mount(createElement(App, { api, initialId: saved.id }));
  await act(async () => {
    editor().dispatch({ selection: { anchor: editor().state.doc.length } });
  });
  await paste([imageFile()]);
  await act(async () => {
    read.resolve(Response.json(newer));
  });
  assert.equal(editor().state.sliceDoc(), saved.markdown);
  assert.equal(uploading(), 1, "the image's place is kept while it uploads");
  assert.equal(
    host.querySelector('[role="alert"]')?.textContent,
    undefined,
    "nothing is decided yet",
  );
  await act(async () => {
    uploads[0]!.response.resolve(
      uploaded
        ? Response.json({ path: asset(1) })
        : Response.json({ error: "Too large." }, { status: 413 }),
    );
  });
  return { newer, alert: host.querySelector('[role="alert"]')!.textContent! };
}

test("a newer version replaces an unedited device copy once the image uploaded into it fails", async () => {
  const { newer, alert } = await uploadWhileChecking(false);
  assert.equal(editor().state.sliceDoc(), newer.markdown);
  assert.doesNotMatch(alert, /別の場所で更新されています/);
});

test("an image uploaded into an outdated device copy is kept and autosave stops", async () => {
  const { alert } = await uploadWhileChecking(true);
  assert.equal(editor().state.sliceDoc(), `${saved.markdown}\n![画像](${asset(1)})\n`);
  assert.match(alert, /別の場所で更新されています/);
});

function palette(docs: { id: string; title: string }[], searches: string[]) {
  const api = client("https://app.test", {}, async (url) => {
    searches.push(new URL(String(url)).searchParams.get("q")!);
    return Response.json({ items: [], next: null });
  });
  return createElement(NotePalette, {
    api,
    docs,
    open: true,
    loading: false,
    error: "",
    onClose() {},
    onSelect() {},
  });
}
async function key(target: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

test("Tab in the note switcher turns full-text search on and off; Shift+Tab moves the focus", async () => {
  await mount(palette([{ id: saved.id, title: "Draft" }], []));
  const field = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const mode = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const hint = () => document.getElementById(field.getAttribute("aria-describedby")!)!.textContent;
  assert.match(hint()!, /Tab で本文も検索/);
  assert.equal((await key(field, { key: "Tab" })).defaultPrevented, true);
  assert.equal(mode.checked, true);
  assert.equal(field.getAttribute("aria-label"), "本文も検索");
  assert.match(hint()!, /Tab でタイトルだけ検索/);
  assert.equal((await key(field, { key: "Tab", shiftKey: true })).defaultPrevented, false);
  assert.equal(mode.checked, true);
  await key(field, { key: "Tab" });
  assert.equal(mode.checked, false);
});

test("a query without matching titles offers to search the text", async () => {
  fakeTimers();
  const searches: string[] = [];
  await mount(palette([{ id: saved.id, title: "Draft" }], searches));
  const field = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const mode = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await input(field, "Dra");
  assert.equal(host.querySelector(".palette-action"), null, "titles match");
  await input(field, "本文の言葉");
  const offer = host.querySelector<HTMLButtonElement>(".palette-action")!;
  assert.equal(offer.textContent, "本文を検索: 本文の言葉");
  assert.ok(offer.classList.contains("active"));
  assert.equal(host.querySelector(".palette-empty"), null);
  await key(field, { key: "Enter" });
  assert.equal(mode.checked, true);
  assert.equal(field.value, "本文の言葉");
  await advance(200);
  assert.deepEqual(searches, ["本文の言葉"]);
  assert.equal(host.querySelector(".palette-action"), null);
  // Clicking the row does the same.
  await key(field, { key: "Tab" });
  assert.equal(mode.checked, false);
  await act(async () => {
    host.querySelector<HTMLButtonElement>(".palette-action")!.click();
  });
  assert.equal(mode.checked, true);
  assert.equal(field.value, "本文の言葉");
});

test("pinning puts the note at the top of the switcher, title search, and full-text search", async () => {
  const alpha: Document = {
    id: "00000000-0000-0000-0000-000000000011",
    title: "Alpha note",
    markdown: "# Alpha note\nshared",
    sha: "1".repeat(40),
  };
  const zeta: Document = {
    id: "00000000-0000-0000-0000-000000000012",
    title: "Zeta note",
    markdown: "# Zeta note\nshared",
    sha: "2".repeat(40),
  };
  let pinned = false;
  const pinCalls: { path: string; body: string }[] = [];
  const api = client("https://app.test", {}, async (url, init) => {
    const parsed = new URL(String(url));
    if (init?.method === "PUT" && parsed.pathname.endsWith("/pin")) {
      const body = String(init.body);
      pinCalls.push({ path: parsed.pathname, body });
      pinned = Boolean(JSON.parse(body).pinned);
      return Response.json({ id: zeta.id, pinned });
    }
    if (parsed.pathname === "/api/docs") {
      return Response.json({
        items: [
          { id: alpha.id, title: alpha.title },
          { id: zeta.id, title: zeta.title, ...(pinned ? { pinned: true } : {}) },
        ],
        next: null,
      });
    }
    if (parsed.pathname === "/api/search") {
      return Response.json({
        items: [
          { id: alpha.id, title: alpha.title, snippet: "shared", rank: 0 },
          {
            id: zeta.id,
            title: zeta.title,
            snippet: "shared",
            rank: 1,
            ...(pinned ? { pinned: true } : {}),
          },
        ],
        next: null,
      });
    }
    return Response.json(
      parsed.pathname.endsWith(alpha.id) ? alpha : { ...zeta, ...(pinned ? { pinned: true } : {}) },
    );
  });
  await mount(createElement(App, { api, initialId: zeta.id }));
  await click("ノートをピン留め");
  assert.deepEqual(pinCalls, [
    { path: `/api/docs/${zeta.id}/pin`, body: JSON.stringify({ pinned: true }) },
  ]);
  assert.equal(button("ピン留めを解除").getAttribute("aria-pressed"), "true");

  await click("ノート一覧");
  const palette = host.querySelector(".palette")!;
  assert.match(palette.textContent!, /ピン留め/);
  const initialButtons = [...palette.querySelectorAll<HTMLButtonElement>(".palette-list button")];
  assert.deepEqual(
    initialButtons.map((node) => node.textContent),
    ["Zeta note", "Alpha note"],
  );

  // Title search ranks the pinned note first even though Alpha comes alphabetically earlier.
  const search = palette.querySelector<HTMLInputElement>('input[type="search"]')!;
  await input(search, "note");
  const titleButtons = [...palette.querySelectorAll<HTMLButtonElement>(".palette-list button")];
  assert.deepEqual(
    titleButtons.map((node) => node.textContent),
    ["Zeta note", "Alpha note"],
  );

  // Full-text search also ranks the pinned note first even with a lower match rank.
  vi.useFakeTimers();
  await act(async () => {
    palette.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  await input(search, "shared");
  await advance(250);
  const fullTextTitles = [...palette.querySelectorAll<HTMLElement>(".palette-list .palette-title")];
  assert.deepEqual(
    fullTextTitles.map((node) => node.textContent),
    ["Zeta note", "Alpha note"],
  );
  vi.useRealTimers();

  // Unpinning restores normal full-text rank and removes the ピン留め section.
  await act(async () => {
    palette.dispatchEvent(new Event("close"));
  });
  await click("ピン留めを解除");
  assert.equal(pinned, false);
  await click("ノート一覧");
  vi.useFakeTimers();
  const reopened = palette.querySelector<HTMLInputElement>('input[type="search"]')!;
  await input(reopened, "shared");
  await advance(250);
  const unpinnedFullTextTitles = [
    ...palette.querySelectorAll<HTMLElement>(".palette-list .palette-title"),
  ];
  assert.deepEqual(
    unpinnedFullTextTitles.map((node) => node.textContent),
    ["Alpha note", "Zeta note"],
  );
  vi.useRealTimers();
  await act(async () => {
    palette.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  await input(reopened, "");
  assert.equal(palette.textContent!.includes("ピン留め"), false);
});

test("create a folder from the picker, save there with Command-N and move the same note back", async () => {
  const { memoryStore } = await import("../../api/dev/demo.ts");
  const { route } = await import("../../api/tests/support.ts");
  const store = memoryStore();
  const api = client("https://app.test", {}, async (input, init) =>
    route(new Request(input, init), store),
  );
  await mount(createElement(App, { api, initialId: null }));
  await click("ノート一覧");
  await click("フォルダを新規作成");
  await input(host.querySelector<HTMLInputElement>('[aria-label="フォルダ名"]')!, "ブログ");
  await click("作成");
  const folder = (await api.folders()).folders[0]!.id;
  const scope = () => host.querySelector('.folder-filters [aria-pressed="true"]')?.textContent;
  assert.equal(scope(), "ブログ");
  const field = host.querySelector<HTMLInputElement>('.palette input[type="search"]')!;
  await input(field, "原稿");
  field.setSelectionRange(1, 1);
  for (const direction of ["ArrowLeft", "ArrowRight"]) {
    assert.equal((await key(field, { key: direction })).defaultPrevented, false);
  }
  field.setSelectionRange(0, 2);
  await key(field, { key: "ArrowLeft" });
  field.setSelectionRange(0, 0);
  await key(field, { key: "ArrowLeft", isComposing: true });
  await key(field, { key: "ArrowLeft", shiftKey: true });
  assert.equal(scope(), "ブログ");
  await key(field, { key: "ArrowLeft" });
  assert.equal(scope(), "メモ");
  field.setSelectionRange(2, 2);
  await key(field, { key: "ArrowRight" });
  assert.equal(scope(), "ブログ");
  assert.equal(field.value, "原稿");
  await key(field, { key: "n", metaKey: true });
  await inputDocument("# テスト原稿\n\n本文");
  await saveNow();
  const note = (await api.list())[0]!;
  assert.equal((await api.folders()).assignments[note.id], folder);
  await click("フォルダを変更");
  assert.equal(
    host.querySelector('.note-folders [aria-pressed="true"]')?.getAttribute("title"),
    "ブログ",
  );
  await click("メモ");
  assert.equal((await api.folders()).assignments[note.id], undefined);
  await click("ノート一覧");
  assert.equal(scope(), "ブログ");
  assert.equal(host.querySelectorAll(".palette-list button").length, 0);
  await click("メモ");
  assert.equal(host.querySelectorAll(".palette-list button").length, 1);
  assert.equal(host.querySelectorAll(".palette select").length, 0);
});
