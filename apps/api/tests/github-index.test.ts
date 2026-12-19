import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { github, type NotebookStorage } from "../src/github.ts";
import { INDEX_DOC_BYTES, SearchIndex } from "../src/search-index.ts";
import { client } from "@descartes/shared";
import { answerGraphql, blobLookups, route, requestUrl, requestJson } from "./support.ts";
import { SqliteStorage } from "./sqlite.ts";

const idOf = (n: number) => `00000000-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;
const shaOf = (n: number) => n.toString(16).padStart(40, "0");
function fixture(storage: NotebookStorage, count = 65) {
  let clock = 0,
    // Above every fixture document's SHA.
    revision = 1_000_000;
  const env = {
    GITHUB_REPOSITORY: "u/index-fixture",
    GITHUB_BRANCH: "main",
    GITHUB_TOKEN: "fixture",
    ACCESS_AUD: "test",
    ACCESS_ISSUER: "https://test.invalid",
  };
  const docs = new Map(
    Array.from({ length: count }, (_, n) => [
      idOf(n),
      { sha: shaOf(n + 1), markdown: `# Note ${n}\nbody needle 検索 ${n}` },
    ]),
  );
  // `blobs`: blobs read (GraphQL lookups and REST); `graphql`: batched GraphQL requests.
  // `notModified`: tree requests answered 304 for a matching If-None-Match.
  // `bytes`: UTF-8 bytes of the bodies read.
  const counts = {
    metadata: 0,
    tree: 0,
    notModified: 0,
    blobs: 0,
    graphql: 0,
    writes: 0,
    contents: 0,
    bytes: 0,
  };
  const served = (sha: string) => {
    const markdown = [...docs.values()].find((doc) => doc.sha === sha)?.markdown;
    if (markdown !== undefined) counts.bytes += Buffer.byteLength(markdown);
    return markdown;
  };
  const send: typeof fetch = async (input, init) => {
    const url = new URL(requestUrl(input));
    if (url.pathname.endsWith("index-fixture")) {
      counts.metadata++;
      return Response.json({ private: true });
    }
    if (url.pathname.includes("/git/trees/")) {
      counts.tree++;
      const tree = [...docs].map(([id, doc]) => ({
        path: `${id}.md`,
        sha: doc.sha,
        type: "blob",
        size: Buffer.byteLength(doc.markdown),
      }));
      const etag = `"${createHash("sha1").update(JSON.stringify(tree)).digest("hex")}"`;
      if (new Headers(init?.headers).get("If-None-Match") === etag) {
        counts.notModified++;
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json({ tree }, { headers: { ETag: etag } });
    }
    if (url.pathname === "/graphql") {
      counts.graphql++;
      counts.blobs += blobLookups(init).length;
      return answerGraphql(init, (sha) => served(sha) ?? null);
    }
    if (url.pathname.includes("/git/blobs/")) {
      counts.blobs++;
      const markdown = served(url.pathname.split("/").at(-1)!)!;
      return Response.json({
        encoding: "base64",
        content: Buffer.from(markdown).toString("base64"),
      });
    }
    const id = url.pathname.split("/").at(-1)!.slice(0, -3);
    if (init?.method === "PUT") {
      counts.writes++;
      const body = requestJson(init);
      if (body.sha !== docs.get(id)?.sha) return new Response(null, { status: 409 });
      const doc = {
        sha: shaOf(++revision),
        markdown: Buffer.from(body.content, "base64").toString(),
      };
      docs.set(id, doc);
      return Response.json({ content: { sha: doc.sha } });
    }
    counts.contents++;
    const doc = docs.get(id)!;
    return Response.json({
      sha: doc.sha,
      encoding: "base64",
      content: Buffer.from(doc.markdown).toString("base64"),
    });
  };
  return {
    counts,
    docs,
    env,
    send,
    /** A new adapter on the same storage, as after a Durable Object eviction. */
    fresh: (through: typeof fetch = send, store = storage) =>
      github(env, through, () => clock, store),
    advance: (ms = 30_001) => {
      clock += ms;
    },
    external: (id: string, markdown: string) => docs.set(id, { sha: shaOf(++revision), markdown }),
  };
}
const apiFor = (store: ReturnType<typeof github>, count: () => void = () => {}) =>
  client("https://app.test", {}, async (input, init) => {
    count();
    return route(new Request(input, init), store);
  });

/** Runs `body` with fresh SQLite storage standing in for the Durable Object's. */
async function withStorage(body: (storage: SqliteStorage) => Promise<void>) {
  const storage = new SqliteStorage();
  try {
    await body(storage);
  } finally {
    storage.close();
  }
}
const blobRows = (storage: SqliteStorage) => storage.count("blobs");

test("the persistent index survives evictions and completes fully indexed searches in a single page", () =>
  withStorage(async (storage) => {
    const f = fixture(storage);
    let coldPages = 0;
    const started = performance.now();
    const first = await apiFor(f.fresh(), () => coldPages++).search("needle");
    const coldMs = performance.now() - started;
    assert.equal(first.items.length, 50);
    assert.equal(f.counts.blobs, 65);
    assert.equal(f.counts.graphql, 1);
    assert.equal(coldPages, 1);
    const coldGithub = f.counts.metadata + f.counts.tree + f.counts.graphql;
    const beforeBlobs = f.counts.blobs;
    let persistedPages = 0;
    const nextStarted = performance.now();
    const second = await apiFor(f.fresh(), () => persistedPages++).search("検索");
    const persistedMs = performance.now() - nextStarted;
    assert.equal(second.items.length, 50);
    assert.equal(f.counts.blobs, beforeBlobs);
    assert.equal(persistedPages, 1);
    assert.equal(f.counts.notModified, 1); // The stored tree snapshot was revalidated.
    // Titles already indexed need no GitHub reads, so the whole list is one page.
    const listed = await f.fresh().list(0);
    assert.equal(listed.items.length, 65);
    assert.equal(listed.next, null);
    assert.equal(f.counts.blobs, beforeBlobs);
    if (process.env.DESCARTES_BENCHMARK === "1")
      console.info(
        JSON.stringify({
          fixture: "65 synthetic documents, local SQLite (not production)",
          cold: {
            httpRequests: coldPages,
            githubRequests: coldGithub,
            githubBlobs: beforeBlobs,
            elapsedMs: coldMs,
          },
          persistedColdWorker: {
            httpRequests: persistedPages,
            githubBlobs: f.counts.blobs - beforeBlobs,
            elapsedMs: persistedMs,
          },
        }),
      );
  }));

test("an evicted adapter opens a document from SQLite without blob or Contents API reads", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 2);
    const first = await f.fresh().get(idOf(1));
    assert.equal(f.counts.blobs, 1);
    assert.deepEqual(await f.fresh().get(idOf(1)), first);
    assert.equal(f.counts.blobs, 1);
    assert.equal(f.counts.contents, 0);
    assert.equal(f.counts.tree, 2);
    assert.equal(f.counts.notModified, 1);
  }));

test("SHA reconciliation handles renames, deleted files and external edits without serving stale indexed bodies", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 2);
    const store = f.fresh();
    await apiFor(store).search("needle");
    f.external(idOf(0), "# Renamed\nnew content");
    f.docs.delete(idOf(1));
    f.advance();
    assert.equal((await apiFor(store).search("needle")).items.length, 0);
    assert.equal((await apiFor(store).search("new content")).items[0]?.title, "Renamed");
    assert.equal(f.counts.blobs, 3); // Only the changed SHA is fetched, not the deleted/unchanged versions.
    const read = await store.get(idOf(0));
    const saved = await store.save(read.id, "# Saved\nimmediate index", read.sha);
    // The save indexed its body locally: an evicted object finds it without blob reads.
    assert.equal((await apiFor(f.fresh()).search("immediate")).items[0]?.id, saved.id);
    assert.equal(f.counts.blobs, 3);
  }));

test("a broken index makes search unavailable, and never reports a successful commit as a failed save", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(storage, 1);
      const store = f.fresh();
      for (const statement of [
        "DROP TRIGGER blobs_insert",
        "DROP TRIGGER blobs_delete",
        "DROP TABLE blob_fts",
        "DROP TABLE blobs",
      ])
        storage.sqlite.exec(statement);
      const read = await store.get(idOf(0));
      const saved = await store.save(read.id, "# Successfully committed\nbody", read.sha);
      assert.notEqual(saved.sha, read.sha);
      assert.equal(f.counts.writes, 1);
      await assert.rejects(apiFor(store).search("committed"), { status: 503 });
      assert.equal(warning.mock.calls.length, 1); // Failure backoff avoids retry storms.
      assert.doesNotMatch(JSON.stringify(warning.mock.calls), /Successfully|fixture|needle/);
    } finally {
      warning.mockRestore();
    }
  }));

test("an index failure returns 503 without scanning GitHub and search recovers after the backoff", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(storage, 2);
      const store = f.fresh();
      assert.equal((await apiFor(store).search("needle")).items.length, 2);
      const exec = storage.sql.exec;
      storage.sql.exec = () => {
        throw new Error("storage unavailable");
      };
      const blobs = f.counts.blobs;
      for (let i = 0; i < 2; i++)
        await assert.rejects(apiFor(store).search("needle"), {
          status: 503,
          message: "検索インデックスを利用できません。",
        });
      assert.equal(f.counts.blobs, blobs);
      assert.equal(warning.mock.calls.length, 1); // The second request is rejected by the backoff.
      storage.sql.exec = exec;
      f.advance();
      assert.equal((await apiFor(store).search("needle")).items.length, 2);
    } finally {
      warning.mockRestore();
    }
  }));

test("the first search on an empty index pages through hydration within the subrequest budget", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 1200);
    const store = f.fresh();
    let cursor: number | null = 0;
    let last;
    let pages = 0;
    do {
      const github = () => f.counts.tree + f.counts.graphql + f.counts.metadata;
      const before = github();
      await store.privateOnly();
      const page = await store.search("needle", cursor);
      // 50 minus Access JWKS, which the adapter never sees.
      assert.ok(github() - before <= 49);
      last = page;
      cursor = page.next;
      pages++;
    } while (cursor !== null);
    assert.equal(pages, 6); // PAGE_DOCS documents per page.
    // The final page has completed the index, so it returns the globally ranked, bounded result.
    assert.equal(last.items.length, 50);
    assert.equal(f.counts.blobs, 1200);
    assert.equal(f.counts.graphql, 12);
    // Later searches are local.
    assert.equal((await store.search("検索 1199")).items[0]?.title, "Note 1199");
    assert.equal(f.counts.graphql, 12);
  }));

test("indexing an old SHA after a newer save cannot replace the current indexed document", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 1);
    const store = f.fresh();
    const original = await store.get(idOf(0));
    const updated = await store.save(original.id, "# Current\ncurrent-term", original.sha);
    // A slow reader indexes the old version after the newer write completed.
    new SearchIndex(storage).put([{ sha: original.sha, markdown: original.markdown }]);
    const result = await apiFor(f.fresh()).search("current-term");
    assert.equal(result.items[0]?.title, updated.title);
    assert.equal((await apiFor(f.fresh()).search("needle")).items.length, 0);
  }));

test("a changed tree prunes versions that are no longer current, at most every ten minutes", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 2);
    const store = f.fresh();
    await apiFor(store).search("needle");
    assert.equal(blobRows(storage), 2);
    f.external(idOf(0), "# Edited\nneedle");
    f.advance();
    await apiFor(store).search("needle");
    assert.equal(blobRows(storage), 3); // Within the interval the old version stays.
    for (let i = 0; i < 20; i++) f.advance();
    f.external(idOf(1), "# Edited too\nneedle");
    await apiFor(store).search("needle");
    assert.equal(blobRows(storage), 2);
    assert.deepEqual(
      (await apiFor(store).search("edited")).items.map((item) => item.title),
      ["Edited", "Edited too"],
    );
  }));

test("cron warming fills a cold index by whole GraphQL pages within the subrequest budget", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 1200);
    const github = () => f.counts.metadata + f.counts.tree + f.counts.graphql + f.counts.blobs;
    const runs = [];
    for (let run = 0; run < 7; run++) {
      const before = { github: github(), blobs: f.counts.blobs, graphql: f.counts.graphql };
      // Each cron invocation may meet an evicted object; Workers Free allows 50 subrequests.
      const report = await f.fresh().warm();
      runs.push({
        ...report,
        blobs: f.counts.blobs - before.blobs,
        graphql: f.counts.graphql - before.graphql,
      });
      assert.ok(github() - before.github - (f.counts.blobs - before.blobs) <= 50);
    }
    const run = { documents: 1200, failed: 0, oversized: 0 };
    // PAGE_DOCS documents per run.
    assert.deepEqual(runs, [
      ...[1000, 800, 600, 400, 200, 0].map((remaining) => ({
        ...run,
        indexed: 200,
        remaining,
        blobs: 200,
        graphql: 2,
      })),
      { ...run, indexed: 0, remaining: 0, unchanged: true, blobs: 0, graphql: 0 },
    ]);
    // A cold request after warming searches and lists from SQLite without any blob reads.
    const blobs = f.counts.blobs;
    assert.equal((await apiFor(f.fresh()).search("needle")).items.length, 50);
    assert.equal((await f.fresh().list(0)).next, null);
    assert.equal(f.counts.blobs, blobs);
    // An external edit costs exactly one blob on the next run, and the old version is pruned.
    f.external(idOf(3), "# Edited\nfresh");
    assert.equal((await f.fresh().warm()).indexed, 1);
    assert.equal(f.counts.blobs, blobs + 1);
    assert.equal(blobRows(storage), 1200);
    assert.equal((await apiFor(f.fresh()).search("fresh")).items[0]?.title, "Edited");
  }));

test("an oversized document is indexed by title only and does not stall warming", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(storage, 20);
      // Over INDEX_DOC_BYTES and PAGE_BYTES.
      f.docs.set(idOf(1), { sha: shaOf(2), markdown: "# Huge secret\n" + "x".repeat(2_200_000) });
      const reports = [];
      for (let run = 0; run < 5; run++) reports.push(await f.fresh().warm(8));
      const run = { documents: 20, failed: 0 };
      // PAGE_BYTES ends a page before or after the large document, which then counts as indexed.
      assert.deepEqual(reports, [
        { ...run, indexed: 1, oversized: 0, remaining: 19 },
        { ...run, indexed: 0, oversized: 1, remaining: 18 },
        { ...run, indexed: 8, oversized: 0, remaining: 10 },
        { ...run, indexed: 8, oversized: 0, remaining: 2 },
        { ...run, indexed: 2, oversized: 0, remaining: 0 },
      ]);
      assert.equal(blobRows(storage), 20);
      assert.equal((await f.fresh().warm()).unchanged, true);
      // Its title is listed without reading it again; its body is read from GitHub when opened.
      const blobs = f.counts.blobs;
      assert.equal((await f.fresh().list(0)).items[1]?.title, "Huge secret");
      assert.equal(f.counts.blobs, blobs);
      assert.equal((await f.fresh().get(idOf(1))).markdown.length, 2_200_014);
      // Only counts were logged.
      assert.doesNotMatch(
        JSON.stringify(warning.mock.calls),
        /search_index_unavailable|Huge|secret/,
      );
      assert.equal(warning.mock.calls.length, 1); // Opening it did not index it again.
    } finally {
      warning.mockRestore();
    }
  }));

test("a page reads at most PAGE_BYTES of bodies, and a larger note alone is stored by title only", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 30);
    // About 60 KB each, so four notes fill a page.
    for (const [id, doc] of f.docs) doc.markdown += "\n" + "本文".repeat(10_000) + id;
    // Over PAGE_BYTES, GRAPHQL_BLOB_BYTES and INDEX_DOC_BYTES.
    f.docs.get(idOf(9))!.markdown += "本文".repeat(50_000);
    const store = f.fresh();
    let cursor: number | null = 0;
    const pages: number[] = [];
    let last;
    do {
      const github = () => f.counts.metadata + f.counts.tree + f.counts.graphql;
      const before = { github: github(), blobs: f.counts.blobs, bytes: f.counts.bytes };
      const response = await route(
        new Request("https://app.test/api/search?q=needle&cursor=" + cursor),
        store,
      );
      // 50 minus Access JWKS, which the adapter never sees.
      assert.ok(github() - before.github <= 49);
      const read = f.counts.blobs - before.blobs;
      // Only a page's single first note may exceed PAGE_BYTES.
      if (read > 1) assert.ok(f.counts.bytes - before.bytes <= 256 * 1024);
      pages.push(read);
      last = await response.json();
      cursor = last.next;
    } while (cursor !== null);
    assert.deepEqual(pages, [4, 4, 1, 1, 4, 4, 4, 4, 4]);
    assert.equal(blobRows(storage), 30);
    // The large note counts as indexed, but only by its title.
    assert.equal(new SearchIndex(storage).markdown(shaOf(10)), null);
    assert.equal(last.items.length, 29);
    assert.ok(last.items.every((item: { id: string }) => item.id !== idOf(9)));
  }));

test("hydration and saves store a note over INDEX_DOC_BYTES by title only without normalizing it", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const normalize = vi.spyOn(String.prototype, "normalize");
    try {
      const f = fixture(storage, 3);
      const huge = "# Huge secret\nneedle " + "x".repeat(INDEX_DOC_BYTES);
      f.docs.set(idOf(1), { sha: shaOf(2), markdown: huge });
      const store = f.fresh();
      let cursor: number | null = 0;
      let pages = 0;
      let last;
      do {
        last = await store.search("needle", cursor);
        cursor = last.next;
        pages++;
      } while (cursor !== null);
      // PAGE_BYTES puts the large note on a page of its own.
      assert.equal(pages, 3);
      assert.deepEqual(
        last.items.map((item) => item.id),
        [idOf(0), idOf(2)],
      );
      const index = new SearchIndex(storage);
      assert.equal(index.missing([...f.docs].map(([id, doc]) => ({ id, sha: doc.sha }))).size, 0);
      assert.equal(index.markdown(shaOf(2)), null);
      assert.equal(index.titles([shaOf(2)]).get(shaOf(2)), "Huge secret");
      // A note saved over the bound is stored by title only right after its commit.
      const read = await store.get(idOf(0));
      const saved = await store.save(
        read.id,
        "# Saved huge\nneedle " + "y".repeat(INDEX_DOC_BYTES),
        read.sha,
      );
      assert.notEqual(saved.sha, read.sha);
      assert.equal(index.markdown(saved.sha), null);
      assert.equal(index.titles([saved.sha]).get(saved.sha), "Saved huge");
      const blobs = f.counts.blobs;
      assert.deepEqual(
        (await apiFor(f.fresh()).search("needle")).items.map((item) => item.id),
        [idOf(2)],
      );
      assert.equal(f.counts.blobs, blobs);
      // Only titles, queries and small notes were normalized, never a large body.
      assert.ok(normalize.mock.contexts.length > 0);
      assert.ok(normalize.mock.contexts.every((text) => String(text).length < 1024));
      // One count per title-only put, and the index stayed usable.
      assert.equal(warning.mock.calls.length, 2);
      assert.doesNotMatch(
        JSON.stringify(warning.mock.calls),
        /search_index_unavailable|Huge|Saved|secret/,
      );
    } finally {
      normalize.mockRestore();
      warning.mockRestore();
    }
  }));

test("a GitHub read failure during indexing returns 502 without disabling the index", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(storage, 3);
      let fail = true;
      const store = f.fresh(async (input, init) => {
        if (fail && new URL(requestUrl(input)).pathname === "/graphql") {
          fail = false;
          return Response.json({ errors: [{ message: "upstream-secret" }] });
        }
        return f.send(input, init);
      });
      const response = await route(new Request("https://app.test/api/search?q=needle"), store);
      assert.equal(response.status, 502);
      assert.doesNotMatch(await response.text(), /upstream-secret/);
      assert.equal(warning.mock.calls.length, 0);
      assert.equal((await apiFor(store).search("needle")).items.length, 3);
      assert.equal(blobRows(storage), 3);
    } finally {
      warning.mockRestore();
    }
  }));

test("an unchanged tree after an eviction skips all index work and revalidates the tree with 304", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 5);
    const complete = { documents: 5, indexed: 5, failed: 0, oversized: 0, remaining: 0 };
    assert.deepEqual(await f.fresh().warm(), complete);
    const { metadata, tree, notModified } = f.counts;
    f.advance(60 * 60_000);
    // A new adapter with the same storage is the next cron run after the object was evicted.
    storage.statements = [];
    assert.deepEqual(await f.fresh().warm(), { ...complete, indexed: 0, unchanged: true });
    assert.ok(storage.statements.every((query) => !/\bblobs\b/.test(query)));
    assert.equal(f.counts.metadata - metadata, 1); // The privacy check still runs.
    assert.equal(f.counts.tree - tree, 1);
    assert.equal(f.counts.notModified - notModified, 1);
    // A changed tree runs the full warm, which indexes only the changed blob.
    f.external(idOf(2), "# Edited\nchanged");
    f.advance(60 * 60_000);
    assert.deepEqual(await f.fresh().warm(), { ...complete, indexed: 1 });
    assert.equal(blobRows(storage), 5);
    // That run completed the new tree, so the next one is skipped again.
    f.advance(60 * 60_000);
    assert.equal((await f.fresh().warm()).unchanged, true);
  }));

test("only a complete warm marks the tree", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 10);
    const mark = () => storage.sqlite.prepare("SELECT value FROM meta WHERE key = 'warm'").get();
    assert.equal((await f.fresh().warm(4)).remaining, 6);
    assert.equal(mark(), undefined);
    // Failed blob reads leave the index incomplete too.
    const failing: typeof fetch = async (input, init) =>
      /\/git\/blobs\/|\/graphql$/.test(requestUrl(input))
        ? new Response(null, { status: 502 })
        : f.send(input, init);
    assert.deepEqual(await f.fresh(failing).warm(), {
      documents: 10,
      indexed: 0,
      failed: 6,
      oversized: 0,
      remaining: 0,
    });
    assert.equal(mark(), undefined);
    assert.equal((await f.fresh().warm()).indexed, 6);
    assert.ok(mark());
    assert.equal((await f.fresh().warm()).unchanged, true);
  }));

test("a prune for another tree clears the mark, so a tree reverted to the marked one is warmed again", () =>
  withStorage(async (storage) => {
    const f = fixture(storage, 3);
    const notebook = f.fresh();
    const complete = { documents: 3, indexed: 3, failed: 0, oversized: 0, remaining: 0 };
    assert.deepEqual(await notebook.warm(), complete);
    const original = f.docs.get(idOf(0))!;
    const indexed = (sha: string) =>
      storage.sqlite.prepare("SELECT count(*) AS count FROM blobs WHERE sha = ?").get(sha)!.count;
    // Between cron runs the tree changes, and a request after the prune interval prunes by it.
    f.external(idOf(0), "# Edited\nchanged");
    f.advance(10 * 60_000);
    await notebook.list(0);
    assert.equal(indexed(original.sha), 0);
    // Reverting the edit restores the marked tree, whose row is gone now.
    f.docs.set(idOf(0), original);
    f.advance(60 * 60_000);
    assert.deepEqual(await f.fresh().warm(), { ...complete, indexed: 1 });
    assert.equal(indexed(original.sha), 1);
    f.advance(60 * 60_000);
    assert.equal((await f.fresh().warm()).unchanged, true);
  }));

test("failing storage degrades list and warm to running without the index", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const broken: NotebookStorage = {
      sql: {
        exec: () => {
          throw new Error("storage-secret");
        },
      },
      transactionSync: () => {
        throw new Error("storage-secret");
      },
    };
    const f = fixture(broken, 3);
    const report = { documents: 0, indexed: 0, failed: 0, oversized: 0, remaining: 0 };
    assert.deepEqual(await f.fresh().warm(), report);
    const store = f.fresh();
    assert.equal((await store.list(0)).items.length, 3);
    f.advance();
    assert.equal((await store.list(0)).items.length, 3);
    assert.equal(f.counts.notModified, 1); // The in-memory ETag still works.
    await assert.rejects(store.search("needle"), { status: 503 });
    assert.doesNotMatch(JSON.stringify(warning.mock.calls), /storage-secret/);
    assert.equal(warning.mock.calls.length, 3); // Two opens and one retry after the backoff.
  } finally {
    warning.mockRestore();
  }
});

test("a transient error opening SQLite retries on the same adapter after backoff", () =>
  withStorage(async (storage) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(storage, 1);
      const exec = storage.sql.exec;
      storage.sql.exec = () => {
        throw new Error("temporarily unavailable");
      };
      const store = f.fresh();
      await assert.rejects(store.search("needle"), { status: 503 });
      storage.sql.exec = exec;
      await assert.rejects(store.search("needle"), { status: 503 });
      assert.equal(f.counts.tree, 0);
      assert.equal(warning.mock.calls.length, 1);
      f.advance();
      assert.equal((await store.search("needle")).items.length, 1);
      assert.equal(storage.count("blobs"), 1);
    } finally {
      warning.mockRestore();
    }
  }));
