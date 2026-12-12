import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { INDEX_DOC_BYTES, SearchIndex, type IndexEntry } from "../apps/api/src/search-index.ts";
import { matchDocument, searchTerms, titleOf } from "../packages/shared/src/index.ts";
import { SqliteStorage } from "./sqlite.ts";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const uuid = (n: number) => `00000000-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;
const ids = (results: { id: string }[]) => results.map((result) => result.id).sort();
const search = (index: SearchIndex, entries: IndexEntry[], query: string) =>
  index.search(entries, searchTerms(query));

function semantics(index: SearchIndex) {
  const docs = [
    "# API 保存\n日本語の検索とＡＰＩ保存",
    '# Work\nneedle foo_bar a%b foo* OR quoted"text C++',
    "# 😀🌙星\n👨‍👩‍👧‍👦 全角１２３",
    "# Mixed\nİSTANBUL ÄPFEL Café e\u0301",
    "untitled body needle",
  ];
  const entries = docs.map((_, id) => ({ id: uuid(id), sha: sha(id + 1) }));
  index.put(docs.map((markdown, id) => ({ sha: sha(id + 1), markdown })));
  for (const query of [
    "検索",
    "日本語",
    "ＡＰＩ 保存",
    "a",
    "語",
    "foo_bar",
    "a%b",
    "foo* OR",
    'quoted"text',
    "C++",
    "😀🌙星",
    "👨‍👩‍👧‍👦",
    "１２３",
    "äpfel",
    "Café",
    "e\u0301",
    "needle -missing",
    "' OR 1=1 --",
    "(",
    "\0",
    // An untitled note's heading is its id.
    "0000-0000-0000-000000000004",
  ]) {
    const expected = docs
      .map((markdown, id) =>
        matchDocument(uuid(id), titleOf(markdown) || uuid(id), markdown, searchTerms(query)),
      )
      .filter((result) => result !== undefined);
    const actual = search(index, entries, query);
    assert.deepEqual(ids(actual), ids(expected), query);
    for (const result of actual) {
      const match = expected.find((item) => item.id === result.id)!;
      assert.equal(result.title, match.title, query);
      assert.equal(result.rank, match.rank, query);
    }
  }
}

test("FTS5 trigram and literal substring semantics agree for Unicode, short terms and query operators", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    assert.equal(index.fts, true);
    semantics(index);
    assert.equal(index.titles([sha(1)]).get(sha(1)), "API 保存");
  } finally {
    storage.close();
  }
});

test("without FTS5 the instr() scan returns the same results", () => {
  const storage = new SqliteStorage();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const exec = storage.sql.exec;
  try {
    // A runtime that cannot create the trigram table.
    storage.sql.exec = (query, ...bindings) => {
      if (query.includes("USING fts5")) throw new Error("no such module: fts5");
      return exec(query, ...bindings);
    };
    const index = new SearchIndex(storage);
    assert.equal(index.fts, false);
    assert.deepEqual(warning.mock.calls, [[JSON.stringify({ event: "search_fts_unavailable" })]]);
    semantics(index);
    // A later start that can create it indexes the rows stored meanwhile.
    storage.sql.exec = exec;
    const upgraded = new SearchIndex(storage);
    assert.equal(upgraded.fts, true);
    const entries = [{ id: uuid(0), sha: sha(1) }];
    assert.deepEqual(ids(search(upgraded, entries, "日本語の")), [uuid(0)]);
    assert.ok(storage.statements.some((query) => query.includes("blob_fts MATCH")));
  } finally {
    warning.mockRestore();
    storage.close();
  }
});

test("queries see only the given tree: deleted documents, old versions and duplicates", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    index.put([{ sha: sha(2), markdown: "# New\nnew needle" }]);
    index.put([{ sha: sha(1), markdown: "# Old\nstale needle" }]);
    const current = [{ id: "id", sha: sha(2) }];
    assert.deepEqual(
      search(index, current, "needle").map((result) => result.title),
      ["New"],
    );
    assert.equal(search(index, current, "stale").length, 0);
    assert.equal(search(index, [], "needle").length, 0);
    assert.deepEqual([...index.missing([{ id: "id", sha: sha(3) }])], [sha(3)]);
    // Duplicate SHAs are separate document IDs, not lost by content-addressed storage.
    assert.equal(search(index, [...current, { id: "copy", sha: sha(2) }], "needle").length, 2);
    // Content-addressed writes are idempotent.
    index.put([{ sha: sha(2), markdown: "# New\nnew needle" }]);
    assert.equal(storage.count("blobs"), 2);
  } finally {
    storage.close();
  }
});

test("titles rank ahead of body hits and snippets are bounded", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    const body = "# First\nneedle " + "x ".repeat(150);
    index.put([
      { sha: sha(1), markdown: body },
      { sha: sha(2), markdown: "# Needle\nbody" },
    ]);
    const entries = [
      { id: "1", sha: sha(1) },
      { id: "2", sha: sha(2) },
    ];
    const results = search(index, entries, "needle");
    assert.deepEqual(
      results.map((result) => [result.id, result.rank]),
      [
        ["2", 0],
        ["1", 1],
      ],
    );
    assert.equal(results[1]?.snippet.length, 200);
    assert.equal(search(index, entries, "x ".repeat(100)).length, 1);
  } finally {
    storage.close();
  }
});

test("a body over INDEX_DOC_BYTES keeps its title, counts as indexed, never matches and is not normalized", () => {
  const storage = new SqliteStorage();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    const index = new SearchIndex(storage);
    const huge = "# Huge secret\nneedle " + "x".repeat(2_200_000);
    assert.equal(index.put([{ sha: sha(1), markdown: huge }]), 1);
    assert.ok(normalize.mock.contexts.every((text) => String(text).length <= 512));
    const entries = [{ id: "huge", sha: sha(1) }];
    assert.equal(index.missing(entries).size, 0);
    assert.equal(index.titles([sha(1)]).get(sha(1)), "Huge secret");
    assert.equal(index.markdown(sha(1)), null);
    assert.equal(index.markdown(sha(2)), undefined);
    assert.deepEqual(search(index, entries, "huge"), []);
    assert.doesNotMatch(JSON.stringify(warning.mock.calls), /Huge|secret|needle/);
  } finally {
    normalize.mockRestore();
    warning.mockRestore();
    storage.close();
  }
});

test("INDEX_DOC_BYTES counts UTF-8 bytes of the body and UTF-16 units of its search text", () => {
  const storage = new SqliteStorage();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const index = new SearchIndex(storage);
    const prefix = "# Edge\nneedle ";
    // Exactly at the bound, in ASCII and in three-byte characters.
    const ascii = prefix + "x".repeat(INDEX_DOC_BYTES - prefix.length);
    const kana = prefix + "x".repeat((INDEX_DOC_BYTES - prefix.length) % 3);
    const wide = kana + "あ".repeat((INDEX_DOC_BYTES - kana.length) / 3);
    assert.equal(Buffer.byteLength(wide), INDEX_DOC_BYTES);
    // Fewer UTF-16 units than the bound but one character more in bytes.
    const over = wide + "あ";
    assert.ok(over.length < INDEX_DOC_BYTES);
    // Small in bytes, but NFKC expands U+FDFA to many characters.
    const ligature = "\uFDFA".normalize("NFKC").length;
    const expands = prefix + "\uFDFA".repeat(Math.ceil(INDEX_DOC_BYTES / ligature));
    assert.ok(Buffer.byteLength(expands) < INDEX_DOC_BYTES);
    const docs = [ascii, wide, over, expands];
    assert.equal(index.put(docs.map((markdown, n) => ({ sha: sha(n + 1), markdown }))), 2);
    assert.deepEqual(
      docs.map((_, n) => typeof index.markdown(sha(n + 1))),
      ["string", "string", "object", "object"],
    );
    const entries = docs.map((_, n) => ({ id: String(n), sha: sha(n + 1) }));
    assert.deepEqual(ids(search(index, entries, "needle")), ["0", "1"]);
    assert.deepEqual(warning.mock.calls, [
      [JSON.stringify({ event: "search_index_oversized", oversized: 2 })],
    ]);
  } finally {
    warning.mockRestore();
    storage.close();
  }
});

test("a row that storage rejects is kept by title only instead of failing the page", () => {
  const storage = new SqliteStorage();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const exec = storage.sql.exec;
  try {
    const index = new SearchIndex(storage);
    // Rejects the full rows of sha(2), and every row of sha(9).
    storage.sql.exec = (query, ...bindings) => {
      if (query.includes("INSERT INTO blobs")) {
        if (bindings[0] === sha(2) && bindings[3] !== null) throw new Error("row-secret");
        if (bindings[0] === sha(9)) throw new Error("storage-secret");
      }
      return exec(query, ...bindings);
    };
    const blobs = [1, 2, 3].map((n) => ({ sha: sha(n), markdown: `# Note ${n}\nneedle` }));
    assert.equal(index.put(blobs), 1);
    assert.equal(storage.count("blobs"), 3);
    assert.equal(index.markdown(sha(2)), null);
    assert.equal(index.titles([sha(2)]).get(sha(2)), "Note 2");
    const entries = [1, 2, 3].map((n) => ({ id: String(n), sha: sha(n) }));
    assert.equal(index.missing(entries).size, 0);
    assert.deepEqual(ids(search(index, entries, "needle")), ["1", "3"]);
    assert.deepEqual(warning.mock.calls, [
      [JSON.stringify({ event: "search_index_row_failed", failed: 1 })],
    ]);
    // When the title-only row fails too, the storage is failing: nothing of the page is kept.
    const page = [4, 9].map((n) => ({ sha: sha(n), markdown: `# Note ${n}\nneedle` }));
    assert.throws(() => index.put(page), /storage-secret/);
    assert.equal(storage.count("blobs"), 3);
  } finally {
    storage.sql.exec = exec;
    warning.mockRestore();
    storage.close();
  }
});

test("the stored tree is diffed or updated by one row, and queries use it only for its own listing", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    const count = 5_000;
    const entries = Array.from({ length: count }, (_, n) => ({
      id: uuid(n),
      sha: sha(n + 1),
      size: 10,
    }));
    index.put(
      entries.map((entry, n) => ({
        sha: entry.sha,
        markdown: `# Note ${n}\nbody ${n % 100 === 0 ? "needle" : "plain"}`,
      })),
    );
    index.saveTree({ etag: '"a"', entries });
    const expected = entries.filter((_, n) => n % 100 === 0).map((entry) => entry.id);
    const changes = () => storage.sqlite.prepare("SELECT total_changes() AS n").get()!.n as number;

    // The published listing is joined from the table, without binding the tree.
    storage.statements = [];
    assert.deepEqual(ids(search(index, entries, "needle")), expected);
    assert.equal(index.missing(entries).size, 0);
    assert.ok(storage.statements.every((query) => !query.includes("json_extract(value, '$[1]')")));

    // A cold start restores the listing; an identical listing rewrites no rows.
    const restarted = new SearchIndex(storage);
    const loaded = restarted.loadTree()!;
    assert.equal(loaded.etag, '"a"');
    assert.deepEqual(loaded.entries, entries);
    let written = changes();
    restarted.saveTree({ etag: '"a"', entries: loaded.entries.slice() });
    assert.equal(changes() - written, 1); // Only the ETag row.

    // An in-place update writes one row and drops the ETag.
    const base = restarted.loadTree()!.entries;
    const updated = base.map((entry, n) => (n === 0 ? { ...entry, sha: sha(9_999) } : entry));
    written = changes();
    restarted.saveTree({ entries: updated }, { base, id: uuid(0) });
    assert.equal(changes() - written, 2); // The row, and the deleted ETag.
    assert.equal(restarted.loadTree(), undefined);
    assert.equal(storage.count("tree_entries"), count);

    // An older listing still held by a request binds its own tree instead.
    assert.deepEqual(ids(search(restarted, base, "needle")), expected);
    assert.deepEqual([...restarted.missing(updated)], [sha(9_999)]);
    // A listing with removed documents is diffed.
    restarted.saveTree({ etag: '"b"', entries: updated.slice(1) });
    assert.equal(storage.count("tree_entries"), count - 1);
  } finally {
    storage.close();
  }
});

test("prune deletes blobs outside the published tree and clears the warm mark only when it deletes", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    index.put([
      { sha: sha(1), markdown: "# A\nneedle" },
      { sha: sha(2), markdown: "# B\nneedle" },
    ]);
    index.prune(); // Nothing published yet: nothing is known to be stale.
    assert.equal(storage.count("blobs"), 2);
    const tree = [{ id: "a", sha: sha(1) }];
    index.saveTree({ etag: '"a"', entries: tree });
    index.setMark("v");
    index.prune();
    assert.equal(storage.count("blobs"), 1);
    assert.equal(index.mark(), null);
    index.setMark("v");
    index.prune();
    assert.equal(index.mark(), "v");
    assert.deepEqual(ids(search(index, tree, "needle")), ["a"]);
    // The FTS index followed the deletion.
    assert.equal(
      storage.sqlite
        .prepare("SELECT count(*) AS n FROM blob_fts WHERE blob_fts MATCH 'needle'")
        .get()!.n,
      1,
    );
  } finally {
    storage.close();
  }
});

test("a changed schema version rebuilds the derived tables", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    index.put([{ sha: sha(1), markdown: "# A\nneedle" }]);
    index.saveTree({ etag: '"a"', entries: [{ id: "a", sha: sha(1) }] });
    new SearchIndex(storage);
    assert.equal(storage.count("blobs"), 1);
    storage.sqlite.exec("UPDATE meta SET value = '0' WHERE key = 'schema'");
    const rebuilt = new SearchIndex(storage);
    assert.equal(storage.count("blobs"), 0);
    assert.equal(rebuilt.loadTree(), undefined);
    assert.equal(rebuilt.fts, true);
    rebuilt.put([{ sha: sha(1), markdown: "# A\nneedle" }]);
    assert.deepEqual(ids(search(rebuilt, [{ id: "a", sha: sha(1) }], "needle")), ["a"]);
  } finally {
    storage.close();
  }
});

test("pinned notes rank ahead of unpinned title hits and survive the 50-result limit", () => {
  const storage = new SqliteStorage();
  try {
    const index = new SearchIndex(storage);
    const entries: IndexEntry[] = Array.from({ length: 60 }, (_, n) => ({
      id: uuid(n),
      sha: sha(n + 1),
    }));
    index.put(
      entries.map((entry, n) => ({
        sha: entry.sha,
        // Note 59 only matches in the body and sorts last alphabetically.
        markdown:
          n === 59 ? "# Zzz\nneedle in body" : `# A${String(n).padStart(2, "0")} needle\nbody ${n}`,
      })),
    );
    const pinnedId = entries[59]!.id;
    const found = index.search(entries, searchTerms("needle"), [pinnedId]);
    assert.equal(found.length, 50);
    assert.equal(found[0]?.id, pinnedId);
    assert.equal(found[0]?.pinned, true);
    assert.equal(found[1]?.pinned, undefined);
  } finally {
    storage.close();
  }
});
