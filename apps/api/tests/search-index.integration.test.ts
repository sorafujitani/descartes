import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { source, startWorker } from "./workerd.ts";

// A test object around the real SearchIndex. It keeps the listing it stored, as the adapter's
// tree does, so queries for that listing exercise the table path rather than bound JSON.
const worker = `
import { DurableObject } from "cloudflare:workers";
import { SearchIndex } from ${JSON.stringify(source("../src/search-index.ts"))};
import { searchTerms } from ${JSON.stringify(source("../../../packages/shared/src/search.ts"))};
export class Index extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.index = new SearchIndex(ctx.storage);
    this.entries = this.index.loadTree()?.entries;
    this.instance = crypto.randomUUID();
  }
  instanceId() { return this.instance; }
  fts() { return this.index.fts; }
  put(blobs) { return this.index.put(blobs); }
  saveTree(snapshot) { this.entries = snapshot.entries; this.index.saveTree(snapshot); }
  update(id, entry) {
    const base = this.entries;
    this.entries = base.filter((e) => e.id !== id).concat(entry ? [entry] : []).sort((a, b) => a.id.localeCompare(b.id));
    this.index.saveTree({ entries: this.entries }, { base, id });
  }
  loadTree() { return this.index.loadTree() ?? null; }
  search(query) { return this.index.search(this.entries, searchTerms(query)); }
  searchIn(entries, query) { return this.index.search(entries, searchTerms(query)); }
  missing() { return [...this.index.missing(this.entries)]; }
  prune() { this.index.prune(); }
  titles(shas) { return Object.fromEntries(this.index.titles(shas)); }
  rows() {
    const count = (sql) => this.ctx.storage.sql.exec(sql).toArray()[0].n;
    return { blobs: count("SELECT count(*) AS n FROM blobs"), fts: count("SELECT count(*) AS n FROM blob_fts WHERE blob_fts MATCH '\\"needle\\"'") };
  }
  restart() { this.ctx.abort("restart"); }
}
export default {
  async fetch(request, env) {
    const { op, args } = await request.json();
    const stub = env.INDEX.get(env.INDEX.idFromName("notebook"));
    try {
      return Response.json({ result: (await stub[op](...args)) ?? null });
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
};`;

const sha = (n: number) => n.toString(16).padStart(40, "0");
const uuid = (n: number) => `00000000-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;

test("the index runs on a real workerd SQLite Durable Object: trigram FTS, short terms, prune and restarts", async () => {
  const mf = await startWorker(worker, "INDEX", "Index");
  async function call<T = never>(op: string, ...args: unknown[]): Promise<T> {
    const response = await mf.dispatchFetch("http://index.test/", {
      method: "POST",
      body: JSON.stringify({ op, args }),
    });
    const data = (await response.json()) as { result?: unknown; error?: string };
    if (op !== "restart" && data.error) throw new Error(data.error);
    return data.result as T;
  }
  const ids = (results: { id: string }[]) => results.map((result) => result.id).sort();
  try {
    assert.equal(await call("fts"), true);
    const docs = [
      "# API 保存\n日本語・ＡＰＩ・trigram needle",
      "# 買い物\n牛乳と卵 needle",
      "# Short\nab cd",
    ];
    const entries = docs.map((_, n) => ({ id: uuid(n), sha: sha(n + 1), size: 10 }));
    assert.equal(
      await call(
        "put",
        docs.map((markdown, n) => ({ sha: sha(n + 1), markdown })),
      ),
      0,
    );
    await call("saveTree", { etag: '"tree"', entries });
    assert.deepEqual(await call("missing"), []);

    assert.deepEqual(ids(await call("search", "日本語 needle")), [uuid(0)]);
    assert.deepEqual(ids(await call("search", "ａｐｉ 保存")), [uuid(0)]); // NFKC + case folding.
    assert.deepEqual(ids(await call("search", "牛乳と")), [uuid(1)]);
    assert.deepEqual(ids(await call("search", "needle")), [uuid(0), uuid(1)]);
    // Terms under three characters are matched without trigrams.
    assert.deepEqual(ids(await call("search", "語")), [uuid(0)]);
    assert.deepEqual(ids(await call("search", "ab")), [uuid(2)]);
    assert.deepEqual(ids(await call("search", "卵 needle")), [uuid(1)]);
    assert.deepEqual(await call("search", "missing-term"), []);
    const [hit] = await call<[{ title: string; rank: number; snippet: string }]>("search", "保存");
    assert.deepEqual(hit, {
      id: uuid(0),
      title: "API 保存",
      rank: 0,
      snippet: "日本語・ＡＰＩ・trigram needle",
    });

    // A saved note replaces one row of the tree; its old version is pruned, FTS rows included.
    await call("put", [{ sha: sha(9), markdown: "# 買い物\n牛乳とパン" }]);
    await call("update", uuid(1), { id: uuid(1), sha: sha(9), size: 10 });
    assert.equal(await call("loadTree"), null); // The ETag no longer describes the rows.
    assert.deepEqual((await call<{ blobs: number; fts: number }>("rows")).blobs, 4);
    await call("prune");
    assert.deepEqual(await call("rows"), { blobs: 3, fts: 1 });
    assert.deepEqual(ids(await call("search", "needle")), [uuid(0)]);
    assert.deepEqual(ids(await call("search", "牛乳とパ")), [uuid(1)]);
    // A listing other than the stored one is bound as JSON.
    assert.deepEqual(ids(await call("searchIn", [{ id: "copy", sha: sha(1) }], "needle")), [
      "copy",
    ]);

    // Everything survives a restart of the object.
    await call("saveTree", {
      etag: '"next"',
      entries: entries.map((entry, n) => (n === 1 ? { ...entry, sha: sha(9) } : entry)),
    });
    const before = await call<string>("instanceId");
    await call("restart");
    assert.notEqual(await call<string>("instanceId"), before);
    const loaded = await call<{ etag: string; entries: unknown[] }>("loadTree");
    assert.equal(loaded.etag, '"next"');
    assert.equal(loaded.entries.length, 3);
    assert.deepEqual(ids(await call("search", "日本語")), [uuid(0)]);
    assert.deepEqual(ids(await call("search", "パン")), [uuid(1)]);
    assert.deepEqual(await call("titles", [sha(1), sha(9)]), {
      [sha(1)]: "API 保存",
      [sha(9)]: "買い物",
    });
    assert.deepEqual(await call("rows"), { blobs: 3, fts: 1 });
  } finally {
    await mf.dispose();
  }
}, 30_000);
