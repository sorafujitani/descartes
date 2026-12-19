import { normalizeSearch, titleOf, type SearchResult } from "@descartes/shared";

/** The synchronous subset of Durable Object SQL storage (`ctx.storage`); tests substitute node:sqlite. */
export interface SqlCursor<T> {
  toArray(): T[];
}
export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}
export interface IndexStorage {
  readonly sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}
export type IndexEntry = { id: string; sha: string; size?: number };
export type IndexBlob = { sha: string; markdown: string };
/** A listing of the current tree with the ETag GitHub sent for it, if it still describes it. */
export type TreeSnapshot = { etag?: string; pinsSha?: string; entries: IndexEntry[] };
/**
 * UTF-8 bytes of the largest body that is stored and full-text indexed; a larger one is stored
 * by title only (`markdown` NULL, empty search text), never matches a full-text query and still
 * counts as indexed. CPU is the bound: Workers Free gives an invocation 10 ms, and NFKC
 * normalization plus FTS5 trigram indexing measured about 18 ms per MB locally, so indexing one
 * body costs at most about 4.5 ms however large the note. A page of index work admits its first
 * document whatever its size, and this keeps even that one cheap.
 *
 * Rows stay far below Durable Object SQLite's 8 MB string, BLOB and row limit: the body is at
 * most this size and its search text at most this many UTF-16 units (3 bytes each).
 */
export const INDEX_DOC_BYTES = 256 * 1024;

// Bump to rebuild: every table here is derived from GitHub, so a new schema starts empty and
// refills through search hydration and the cron warm instead of migrating rows.
const SCHEMA = "1";
const TABLES = [
  // Immutable Git blobs by SHA. `markdown` is NULL and `search_text` empty for a title-only row.
  "CREATE TABLE blobs (rowid INTEGER PRIMARY KEY, sha TEXT NOT NULL UNIQUE, title TEXT NOT NULL, normalized_title TEXT NOT NULL, markdown TEXT, search_text TEXT NOT NULL)",
  // The latest tree listing the adapter published: GitHub's docs/ subtree, id -> blob SHA.
  "CREATE TABLE tree_entries (id TEXT PRIMARY KEY, sha TEXT NOT NULL, size INTEGER)",
  "CREATE INDEX tree_entries_sha ON tree_entries(sha)",
];
const FTS = [
  "CREATE VIRTUAL TABLE blob_fts USING fts5(search_text, content='blobs', content_rowid='rowid', tokenize='trigram')",
  "CREATE TRIGGER blobs_insert AFTER INSERT ON blobs BEGIN INSERT INTO blob_fts(rowid, search_text) VALUES (new.rowid, new.search_text); END",
  "CREATE TRIGGER blobs_delete AFTER DELETE ON blobs BEGIN INSERT INTO blob_fts(blob_fts, rowid, search_text) VALUES ('delete', old.rowid, old.search_text); END",
];
const DROP = [
  "DROP TRIGGER IF EXISTS blobs_insert",
  "DROP TRIGGER IF EXISTS blobs_delete",
  "DROP TABLE IF EXISTS blob_fts",
  "DROP TABLE IF EXISTS blobs",
  "DROP TABLE IF EXISTS tree_entries",
];
// `meta` keys: the schema version, the ETag and pins blob SHA of `tree_entries`, and the warm mark.
const ETAG = "tree_etag";
const PINS = "tree_pins";
const WARM = "warm";

type Row = {
  sha: string;
  title: string;
  normalizedTitle: string;
  /** `null` (with empty `text`) for a row stored by title only. */
  markdown: string | null;
  text: string;
};
/** Whether `text` has at most `limit` UTF-8 bytes; it is encoded only when its length cannot tell. */
function fitsBytes(text: string, limit: number) {
  // A UTF-16 unit takes one to three UTF-8 bytes.
  if (text.length > limit) return false;
  if (text.length * 3 <= limit) return true;
  return new TextEncoder().encode(text).length <= limit;
}
const titleOnly = (row: Row): Row => ({ ...row, markdown: null, text: "" });
function indexRow({ sha, markdown }: IndexBlob): Row {
  const title = titleOf(markdown).slice(0, 512);
  const row = { sha, title, normalizedTitle: normalizeSearch(title), markdown, text: "" };
  // Sized before normalizing, so an oversized body costs no normalization or indexing CPU.
  if (!fitsBytes(markdown, INDEX_DOC_BYTES)) return titleOnly(row);
  const text = normalizeSearch(markdown);
  // NFKC expands some characters (ligatures, U+FDFA) many times over; indexing CPU follows the text.
  return text.length > INDEX_DOC_BYTES ? titleOnly(row) : { ...row, text };
}
async function sha256(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/*
 * Listings are bound to SQL as one JSON string, which the 8 MB string limit bounds too: at about
 * 90 bytes per note, some 90,000 notes. They are not chunked: parsing GitHub's listing of a tree
 * that large would likely exceed an invocation's 10 ms of CPU first.
 */
const pairs = (entries: IndexEntry[]) => JSON.stringify(entries.map(({ id, sha }) => [id, sha]));
/** Hash of the sorted id/SHA pairs; equal trees have equal versions whatever their order. */
export const treeVersion = (entries: IndexEntry[]) =>
  sha256(pairs([...entries].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))));
const byId = (a: IndexEntry, b: IndexEntry) => a.id.localeCompare(b.id);

// Every statement variant is built here from constant fragments; values are always bound.
// `e(id, sha)` is the published tree table, or the bound JSON tree of an older listing.
const SOURCES = {
  table: "tree_entries",
  json: "(SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS sha FROM json_each(?))",
} as const;
type Source = keyof typeof SOURCES;
const heading = "(CASE WHEN b.title = '' THEN e.id ELSE b.normalized_title END)";
const missingSql = (source: string) =>
  `SELECT DISTINCT e.sha AS sha FROM ${source} e WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.sha = e.sha)`;
function searchSql(source: string, trigram: boolean) {
  const titleMatches = `NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(${heading}, t.value) = 0)`;
  const matches = `NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(b.search_text, t.value) = 0 AND instr(${heading}, t.value) = 0)`;
  const pinned = "CASE WHEN e.id IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END";
  // The title is part of the body except for untitled notes, whose heading is their id.
  const fts = trigram
    ? "AND (b.rowid IN (SELECT rowid FROM blob_fts WHERE blob_fts MATCH ?) OR b.title = '')"
    : "";
  return `SELECT e.id AS id, CASE WHEN b.title = '' THEN e.id ELSE b.title END AS title,
    substr(b.markdown, CASE WHEN instr(b.markdown, char(10)) > 0 THEN instr(b.markdown, char(10)) + 1 ELSE length(b.markdown) + 1 END, 200) AS snippet,
    CASE WHEN ${titleMatches} THEN 0 ELSE 1 END AS rank,
    ${pinned} AS pinned
    FROM ${source} e JOIN blobs b ON b.sha = e.sha
    WHERE b.markdown IS NOT NULL AND ${matches} ${fts}
    ORDER BY pinned DESC, rank, title COLLATE NOCASE, id LIMIT 50`;
}
const MISSING = { table: missingSql(SOURCES.table), json: missingSql(SOURCES.json) };
const SEARCH = {
  table: [searchSql(SOURCES.table, false), searchSql(SOURCES.table, true)],
  json: [searchSql(SOURCES.json, false), searchSql(SOURCES.json, true)],
} as const;

/**
 * The full-text index and current tree of one notebook, in its Durable Object's SQLite. The
 * object is already scoped to one repository, branch and credential, and this class is the
 * database's only user, so every method is a few synchronous local statements.
 */
export class SearchIndex {
  /** False when FTS5 trigram tables cannot be created; queries then scan with instr(). */
  readonly fts: boolean;
  /** The listing `tree_entries` holds, so queries for it join the table instead of binding JSON. */
  private published: IndexEntry[] | undefined;
  private sql: SqlStorage;
  constructor(private storage: IndexStorage) {
    const sql = (this.sql = storage.sql);
    // PRAGMA user_version is not available in Durable Objects, so the version lives in `meta`.
    storage.transactionSync(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      if (this.meta("schema") === SCHEMA) return;
      for (const statement of [...DROP, "DELETE FROM meta", ...TABLES]) sql.exec(statement);
      this.setMeta("schema", SCHEMA);
    });
    this.fts = this.createFts();
  }
  private createFts() {
    try {
      this.storage.transactionSync(() => {
        const found = this.sql
          .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'blob_fts'")
          .toArray();
        if (found.length) return;
        for (const statement of FTS) this.sql.exec(statement);
        // Covers rows stored while FTS was unavailable.
        this.sql.exec("INSERT INTO blob_fts(blob_fts) VALUES ('rebuild')");
      });
      return true;
    } catch {
      console.warn(JSON.stringify({ event: "search_fts_unavailable" }));
      return false;
    }
  }
  private meta(key: string) {
    return this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray()[0]?.value;
  }
  private setMeta(key: string, value: string | undefined) {
    if (value === undefined) this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else
      this.sql.exec(
        "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        key,
        value,
      );
  }
  /** How statements read `entries` as `e(id, sha)`: the table when it holds them, else JSON. */
  private source(entries: IndexEntry[]): { kind: Source; params: unknown[] } {
    if (entries === this.published) return { kind: "table", params: [] };
    return { kind: "json", params: [pairs(entries)] };
  }

  /** The stored listing, only when an ETag can still revalidate it. */
  loadTree(): TreeSnapshot | undefined {
    const etag = this.meta(ETAG);
    if (etag === undefined) return undefined;
    const pinsSha = this.meta(PINS);
    const entries = this.sql
      .exec<{ id: string; sha: string; size: number | null }>(
        "SELECT id, sha, size FROM tree_entries",
      )
      .toArray()
      .map(({ id, sha, size }) => (size === null ? { id, sha } : { id, sha, size }))
      .sort(byId);
    this.published = entries;
    return {
      etag,
      ...(pinsSha === undefined ? {} : { pinsSha }),
      entries,
    };
  }
  /**
   * Stores a published listing. With `change` (an in-place update of `base` at one id) and the
   * table still holding `base`, only that row is written; otherwise the table is diffed, so
   * unchanged rows cost no writes either way.
   */
  saveTree({ etag, pinsSha, entries }: TreeSnapshot, change?: { base: IndexEntry[]; id: string }) {
    const base = this.published;
    this.published = undefined;
    this.storage.transactionSync(() => {
      if (change && change.base === base) {
        const entry = entries.find((e) => e.id === change.id);
        if (entry)
          this.sql.exec(
            "INSERT INTO tree_entries(id, sha, size) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET sha = excluded.sha, size = excluded.size",
            entry.id,
            entry.sha,
            entry.size ?? null,
          );
        else this.sql.exec("DELETE FROM tree_entries WHERE id = ?", change.id);
      } else {
        const rows = JSON.stringify(entries.map(({ id, sha, size }) => [id, sha, size ?? null]));
        this.sql.exec(
          "DELETE FROM tree_entries WHERE id NOT IN (SELECT json_extract(value, '$[0]') FROM json_each(?))",
          rows,
        );
        this.sql.exec(
          `INSERT INTO tree_entries(id, sha, size)
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?) WHERE true
          ON CONFLICT(id) DO UPDATE SET sha = excluded.sha, size = excluded.size
          WHERE sha <> excluded.sha OR size IS NOT excluded.size`,
          rows,
        );
      }
      this.setMeta(ETAG, etag);
      this.setMeta(PINS, pinsSha);
    });
    this.published = entries;
  }
  /** Deletes blobs that are not in the published tree; never by an older listing. */
  prune() {
    if (!this.published) return;
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM blobs WHERE sha NOT IN (SELECT sha FROM tree_entries)");
      // A deletion may have removed rows of the marked tree; a cleared mark costs one local check.
      if (this.changes()) this.setMeta(WARM, undefined);
    });
  }
  private changes() {
    return this.sql.exec<{ n: number }>("SELECT changes() AS n").toArray()[0]?.n ?? 0;
  }
  /** Tree version of the last complete warm. */
  mark(): string | null {
    return this.meta(WARM) ?? null;
  }
  setMark(version: string) {
    this.setMeta(WARM, version);
  }

  titles(shas: string[]): Map<string, string> {
    if (!shas.length) return new Map();
    const rows = this.sql
      .exec<{ sha: string; title: string }>(
        "SELECT sha, title FROM blobs WHERE sha IN (SELECT value FROM json_each(?))",
        JSON.stringify([...new Set(shas)]),
      )
      .toArray();
    return new Map(rows.map(({ sha, title }) => [sha, title]));
  }
  /** Body of one blob: `undefined` when unindexed, `null` when stored by title only. */
  markdown(sha: string): string | null | undefined {
    return this.sql
      .exec<{ markdown: string | null }>("SELECT markdown FROM blobs WHERE sha = ?", sha)
      .toArray()[0]?.markdown;
  }
  /** SHAs of `entries` that have no row yet. */
  missing(entries: IndexEntry[]): Set<string> {
    if (!entries.length) return new Set();
    const { kind, params } = this.source(entries);
    const rows = this.sql.exec<{ sha: string }>(MISSING[kind], ...params).toArray();
    return new Set(rows.map((row) => row.sha));
  }
  private insert({ sha, title, normalizedTitle, markdown, text }: Row) {
    this.sql.exec(
      `INSERT INTO blobs(sha, title, normalized_title, markdown, search_text)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha) DO NOTHING`,
      sha,
      title,
      normalizedTitle,
      markdown,
      text,
    );
  }
  /**
   * Stores `blobs` in one transaction; returns how many were stored by title only, because their
   * body is over INDEX_DOC_BYTES or because storage rejected the full row.
   */
  put(blobs: IndexBlob[]) {
    let oversized = 0,
      failed = 0;
    this.storage.transactionSync(() => {
      for (const blob of blobs) {
        const row = indexRow(blob);
        if (row.markdown === null) {
          oversized++;
          this.insert(row);
          continue;
        }
        try {
          this.insert(row);
        } catch {
          // One rejected row degrades to its title instead of failing the page. If the title
          // alone fails too, the storage is failing, and the transaction is rolled back.
          this.insert(titleOnly(row));
          failed++;
        }
      }
    });
    // Counts only: never titles, paths, bodies or error messages.
    if (oversized) console.warn(JSON.stringify({ event: "search_index_oversized", oversized }));
    if (failed) console.warn(JSON.stringify({ event: "search_index_row_failed", failed }));
    return oversized + failed;
  }
  /**
   * Matches of `entries` for normalized `terms`: every term in the title or body, titles first.
   * Rows without a stored body never match, as before they were indexed at all.
   */
  search(entries: IndexEntry[], terms: string[], pinned: readonly string[] = []): SearchResult[] {
    if (!entries.length || !terms.length) return [];
    const { kind, params: tree } = this.source(entries);
    // Trigrams need three characters; shorter terms are matched by instr() alone.
    const long = this.fts
      ? terms.filter((term) => Array.from(term).length >= 3 && !term.includes("\0"))
      : [];
    const params: unknown[] = [
      JSON.stringify(terms),
      JSON.stringify(pinned),
      ...tree,
      JSON.stringify(terms),
    ];
    if (long.length)
      params.push(long.map((term) => '"' + term.replaceAll('"', '""') + '"').join(" AND "));
    return this.sql
      .exec<SearchResult & { pinned?: number }>(SEARCH[kind][long.length ? 1 : 0], ...params)
      .toArray()
      .map(({ id, title, snippet, rank, pinned: isPinned }) => ({
        id,
        title,
        snippet,
        rank,
        ...(isPinned ? { pinned: true } : {}),
      }));
  }
}
