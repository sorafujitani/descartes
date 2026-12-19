import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import demo, { memoryStore } from "../dev/demo.ts";
import { body } from "../src/http.ts";
import { HttpError } from "../src/repository.ts";
import { route } from "./support.ts";

const request = (path: string, init?: RequestInit) =>
  new Request("https://app.test/api/" + path, init);
test("Hono validates cursors, IDs, JSON and write origin, with private error responses", async () => {
  const store = memoryStore();
  const cases: [Request, number][] = [
    ...["-1", "1.5", "1e2", "Infinity", "9007199254740992", "%20"].map(
      (cursor): [Request, number] => [request("docs?cursor=" + cursor), 400],
    ),
    [request("docs/not-an-id"), 404],
    [request("docs", { method: "POST", body: '{"markdown":"# A"}' }), 403],
    [
      request("docs", { method: "POST", body: "invalid", headers: { "X-Descartes-Write": "1" } }),
      400,
    ],
    [
      request("docs", {
        method: "POST",
        body: '{"markdown":"# A"}',
        headers: { "X-Descartes-Write": "1", Origin: "https://evil.test" },
      }),
      403,
    ],
  ];
  for (const [req, status] of cases) {
    const response = await route(req, store);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(typeof (await response.json()).error, "string");
  }
  const hidden = await route(request("docs"), {
    ...store,
    async list() {
      throw new Error("private secret");
    },
  });
  assert.equal(hidden.status, 502);
  assert.deepEqual(await hidden.json(), { error: "Request failed." });
});

test("read handlers return JSON and keep private headers for successes and unexpected failures", async () => {
  const store = memoryStore();
  const doc = await store.save(crypto.randomUUID(), "# A");
  const cases = [
    { path: "docs/" + doc.id, status: 200, body: doc },
    { path: "search", status: 200, body: { items: [], next: null } },
    { path: "search?q=A", status: 502, body: { error: "Request failed." } },
  ];
  for (const { path, status, body } of cases) {
    const response = await route(request(path), {
      ...store,
      async search() {
        throw "private error detail";
      },
    });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
    assert.equal(response.headers.get("Content-Type"), "application/json");
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  }
});

test("streamed body limits cancel the stream and release its reader", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(3));
      controller.enqueue(new Uint8Array(2));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = request("assets", { method: "POST", body: stream, duplex: "half" } as RequestInit);
  await assert.rejects(body(req, 4), { status: 413 });
  assert.equal(cancelled, true);
  assert.equal(req.body?.locked, false);
  await assert.rejects(
    body(request("docs", { method: "POST", body: "12345", headers: { "Content-Length": "5" } }), 4),
    { status: 413 },
  );
});

test("the demo shares Hono routes but cannot serve a non-loopback hostname", async () => {
  const denied = await demo.fetch(new Request("https://public.test/api/docs"));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Cache-Control"), "private, no-store");
  const allowed = await demo.fetch(new Request("http://127.0.0.1:8788/api/docs"));
  assert.equal(allowed.status, 200);
});

test("a complete list carries an ETag and an unchanged list is an empty 304", async () => {
  const store = memoryStore();
  await store.save(crypto.randomUUID(), "# A");
  const first = await route(request("docs"), store);
  const etag = first.headers.get("ETag")!;
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  const again = await route(request("docs", { headers: { "If-None-Match": etag } }), store);
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("Cache-Control"), "private, no-store");
  assert.equal(await again.text(), "");
  // The edge returns a compressed list with a weak ETag, which clients send back as is.
  const weak = await route(request("docs", { headers: { "If-None-Match": "W/" + etag } }), store);
  assert.equal(weak.status, 304);
  const head = await route(request("docs", { method: "HEAD" }), store);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("ETag"), etag);
  assert.equal(await head.text(), "");
  await store.save(crypto.randomUUID(), "# B");
  const changed = await route(request("docs", { headers: { "If-None-Match": etag } }), store);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).items.length, 2);
});

test("mounted routes keep strict paths and a consistent JSON fallback", async () => {
  const store = memoryStore();
  for (const path of ["docs/", "search/", "assets", "unknown"]) {
    const response = await route(request(path), store);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await response.json(), { error: "Not found." });
  }
});

test("document writes reject oversized or invalid JSON and versions before storage", async () => {
  const store = {
    ...memoryStore(),
    async save(): Promise<never> {
      assert.fail("invalid input must not reach storage");
    },
  };
  const headers = { "X-Descartes-Write": "1" };
  const id = crypto.randomUUID();
  for (const [path, method, body, status] of [
    ["docs", "POST", "null", 400],
    ["docs", "POST", JSON.stringify({ markdown: "# " + "x".repeat(768 * 1024) }), 413],
    ["docs/" + id, "PUT", JSON.stringify({ markdown: "# A", sha: 42 }), 400],
  ] as const) {
    const response = await route(request(path, { method, body, headers }), store);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  }
});

test("reads overlap the privacy check but never answer before it passes; writes wait for it", async () => {
  const store = memoryStore();
  let release!: (ok: boolean) => void;
  let listed = false;
  let saved = false;
  const freshness: (boolean | undefined)[] = [];
  const check = (options?: { fresh?: boolean }) =>
    new Promise<void>((resolve, reject) => {
      freshness.push(options?.fresh);
      release = (ok) =>
        ok ? resolve() : reject(new HttpError(403, "A private document repository is required."));
    });
  const guarded = {
    ...store,
    privateOnly: check,
    async list(cursor: number) {
      listed = true;
      return store.list(cursor);
    },
    async save(id: string, markdown: string, sha?: string) {
      saved = true;
      return store.save(id, markdown, sha);
    },
  };
  const read = route(request("docs"), guarded);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(listed, true);
  release(false);
  const denied = await read;
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /items/);
  const write = route(
    request("docs", {
      method: "POST",
      body: '{"markdown":"# A"}',
      headers: { "X-Descartes-Write": "1" },
    }),
    guarded,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(saved, false);
  release(true);
  assert.equal((await write).status, 201);
  // Reads may reuse a recent confirmation; writes must always ask GitHub again.
  assert.deepEqual(freshness, [false, true]);
});

test("malformed UTF-8 is rejected instead of silently changing the note", async () => {
  const store = memoryStore();
  const bytes = new TextEncoder().encode(JSON.stringify({ markdown: "# A" }));
  bytes[bytes.indexOf(65)] = 0xff;
  const response = await route(
    request("docs", {
      method: "POST",
      body: bytes,
      headers: { "X-Descartes-Write": "1" },
    }),
    store,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid JSON." });
  assert.deepEqual((await store.list(0)).items, []);
});
