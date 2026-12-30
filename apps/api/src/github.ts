import { folderFile } from "./github/folders.ts";
import { applyFolderChange } from "./folders.ts";
import { inFolder, titleOf, searchTerms, type Document } from "@descartes/shared";
import { semaphore } from "./concurrency.ts";
import { documentBlobs, PAGE_DOCS } from "./github/blobs.ts";
import { decode, githubHttp, putContent } from "./github/client.ts";
import { indexAccess } from "./github/index-access.ts";
import { pinFile } from "./github/pins.ts";
import { documentTree, type Entry } from "./github/tree.ts";
import { fail, type Repository } from "./repository.ts";
import { treeVersion, type IndexStorage } from "./search-index.ts";
import { SingleFlight } from "./single-flight.ts";

export interface GitHubEnv {
  GITHUB_REPOSITORY: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;
}
/** The Notebook Durable Object's SQLite storage, which holds the index and the tree snapshot. */
export type NotebookStorage = IndexStorage;
/*
 * Workers Free allows 50 external subrequests per invocation, and every RPC call into the
 * Notebook object is its own invocation. Its SQLite storage is local and costs no subrequest.
 * Fixed GitHub cost per invocation: privacy 1 + tree 2 (the docs subtree, plus the branch when
 * docs/ is missing), and Access JWKS 1 in case the adapter shares the Worker's invocation = 4.
 * Blob reads of one page (GraphQL batches and REST blobs) get PAGE_BUDGET = 45: 4 + 45 = 49.
 * One GraphQL request carries up to GRAPHQL_BATCH small blobs, so a cold page of PAGE_DOCS
 * notes costs two subrequests instead of one per note.
 */
const PAGE_BUDGET = 45;
// Cron runs have no Access JWKS read: privacy 1 + tree 2 + 46 = 49.
const WARM_BUDGET = 46;
// One page per cron run, with the same bounds as a request: a cron invocation has the same CPU
// limit, and a run cut short by limits loses at most that page.
const WARM_BLOBS = PAGE_DOCS;
const CONCURRENCY = 6;
const PRIVACY_TTL = 60_000;
const PRUNE_INTERVAL = 10 * 60_000;
export type WarmReport = {
  documents: number;
  /** Documents indexed by this run. */
  indexed: number;
  /** Unindexed documents left when a GitHub read failed; the run stops at the first failure. */
  failed: number;
  /** Documents indexed by title only: the body is over INDEX_DOC_BYTES or storage rejected it. */
  oversized: number;
  /** Unindexed documents left for later runs by this run's budget. */
  remaining: number;
  /** The tree matched the last complete warm, so no index work was done. */
  unchanged?: true;
};
export type GitHubRepository = Repository & {
  /** Background index maintenance for the cron handler; deliberately not part of the HTTP API. */
  warm(blobBudget?: number): Promise<WarmReport>;
};

/**
 * One adapter per repository/credential/branch, retained by the Notebook Durable Object (never a
 * public HTTP cache). `storage` keeps the search index, the tree snapshot and the last complete
 * warm across evictions; without it, full-text search is unavailable.
 */
export function github(
  env: GitHubEnv,
  send: typeof fetch = fetch,
  now = Date.now,
  storage?: NotebookStorage,
): GitHubRepository {
  const { request, call } = githubHttp(env, send);
  const branch = env.GITHUB_BRANCH || "main";
  const ref = encodeURIComponent(branch);
  const { indexed, indexUsable } = indexAccess(storage, now);
  const blobSlot = semaphore(CONCURRENCY);
  const readBlob = (sha: string) =>
    blobSlot(async () => {
      const data = await (await call("/git/blobs/" + sha)).json();
      if (data.encoding && data.encoding !== "base64") fail(502, "Invalid GitHub blob encoding.");
      return decode(data.content);
    });
  const { titles, remember, cached, blob, readPage } = documentBlobs(
    env.GITHUB_REPOSITORY,
    request,
    readBlob,
    blobSlot,
  );
  const folders = folderFile(call, branch);
  const pinsFile = pinFile(call, branch, readBlob);
  let prunedAt = -Infinity;
  function prune() {
    prunedAt = now();
    indexed((database) => database.prune());
  }
  let hashed: { entries: Entry[]; version: Promise<string> } | undefined;
  /** `treeVersion`, cached for the listing that a tree read and `warm` share. */
  function versionOf(entries: Entry[]) {
    if (hashed?.entries !== entries) hashed = { entries, version: treeVersion(entries) };
    return hashed.version;
  }
  const tree = documentTree(
    call,
    branch,
    now,
    () => {
      if (now() - prunedAt >= PRUNE_INTERVAL) prune();
    },
    storage && {
      load: () => indexed((database) => database.loadTree()),
      save: (snapshot, change) => indexed((database) => database.saveTree(snapshot, change)),
    },
  );
  const checkingPrivate = new SingleFlight<"repo", void>();
  // Only a confirmed private=true result is reused, and only by reads.
  let privateUntil = -Infinity;
  let writes: Promise<unknown> = Promise.resolve();
  /** Contents API writes to the same branch must be serialized, even for different files. */
  function enqueueWrite<T>(operation: () => Promise<T>, invalidate = true): Promise<T> {
    const result = writes.then(async () => {
      try {
        return await operation();
      } finally {
        if (invalidate) tree.invalidate();
      }
    });
    writes = result.catch(() => {});
    return result;
  }
  /**
   * Saves a document and applies its new SHA before another request can observe it. A failed
   * document write invalidates the tree because the remote outcome is unknown.
   */
  function write(
    path: string,
    bytes: Uint8Array,
    sha?: string,
    committed?: (version: string) => void,
    prepare?: () => Promise<unknown>,
  ): Promise<string> {
    const result = enqueueWrite(async () => {
      if (prepare) await prepare();
      const version = await putContent(call, branch, path, "Save " + path, bytes, sha);
      committed?.(version);
      return version;
    }, false);
    return result.catch((error) => {
      if (committed) tree.invalidate();
      throw error;
    });
  }
  async function privateOnly({ fresh = false } = {}) {
    // A short success-only window removes a GitHub round trip from most reads; writes never use it.
    if (!fresh && now() < privateUntil) return;
    await checkingPrivate.run("repo", undefined, async () => {
      try {
        if ((await (await call("")).json()).private !== true)
          fail(403, "A private document repository is required.");
        privateUntil = now() + PRIVACY_TTL;
      } catch (error) {
        privateUntil = -Infinity;
        throw error;
      }
    });
  }
  return {
    privateOnly,
    async warm(blobBudget = WARM_BLOBS) {
      const report: WarmReport = {
        documents: 0,
        indexed: 0,
        failed: 0,
        oversized: 0,
        remaining: 0,
      };
      if (!indexUsable()) return report;
      await privateOnly();
      const prunedBefore = prunedAt;
      const { entries } = await tree.read();
      report.documents = entries.length;
      const version = await versionOf(entries);
      const mark = indexed((database) => database.mark());
      if (mark === version) return { ...report, unchanged: true };
      // The tree read may already have pruned; otherwise prune here so every run bounds the table.
      if (prunedAt === prunedBefore) prune();
      const missing = indexed((database) => database.missing(entries));
      if (!missing) return { ...report, remaining: entries.length };
      report.remaining = missing.size;
      if (missing.size && blobBudget > 0) {
        let page;
        try {
          page = await readPage(
            entries,
            0,
            (sha) => missing.has(sha),
            { left: WARM_BUDGET },
            Math.min(blobBudget, PAGE_DOCS),
          );
        } catch {
          return { ...report, failed: report.remaining, remaining: 0 };
        }
        const oversized = indexed((database) => database.put(page.bodies));
        if (oversized === undefined) return report;
        report.indexed = page.bodies.length - oversized;
        report.oversized = oversized;
        report.remaining -= page.bodies.length;
      }
      if (report.remaining === 0) indexed((database) => database.setMark(version));
      return report;
    },
    async list(cursor) {
      const { entries: docs, pinsSha } = await tree.read();
      const budget = { left: PAGE_BUDGET };
      const pins = await pinsFile.read(pinsSha, budget);
      const known = new Map<string, string>();
      const unknown: string[] = [];
      for (const { sha } of docs.slice(cursor)) {
        const title = titles.get(sha);
        if (title !== undefined) known.set(sha, title);
        else unknown.push(sha);
      }
      for (const [sha, title] of indexed((database) => database.titles(unknown)) ?? []) {
        titles.set(sha, title);
        known.set(sha, title);
      }
      // Known titles cost no GitHub request or indexing, so only unknown ones bound a page.
      const { end, bodies } = await readPage(docs, cursor, (sha) => !known.has(sha), budget);
      for (const { sha, markdown } of bodies) known.set(sha, titleOf(markdown).slice(0, 512));
      if (bodies.length) indexed((database) => database.put(bodies));
      const items = docs.slice(cursor, end).map((f) => ({
        id: f.id,
        title: known.get(f.sha) || f.id,
        ...(pins.has(f.id) ? { pinned: true } : {}),
      }));
      return { items, next: end < docs.length ? end : null };
    },
    folders: folders.read,
    changeFolder(change) {
      return enqueueWrite(async () => {
        if (change.type === "move") {
          const response = await call("/contents/docs/" + change.id + ".md?ref=" + ref);
          await response.body?.cancel();
        }
        return folders.update((state) => applyFolderChange(state, change));
      }, false);
    },
    async search(query, cursor = 0, folder) {
      const terms = searchTerms(query);
      if (!terms.length) return { items: [], next: null };
      // Scanning GitHub blobs instead is too slow and too expensive in subrequests to be a
      // useful fallback, so an unusable index is reported rather than hidden.
      const unavailable: () => never = () => fail(503, "検索インデックスを利用できません。");
      if (!indexUsable()) unavailable();
      const { entries: all, pinsSha } = await tree.read();
      const scope = folder ? await folders.read() : undefined;
      const entries = scope ? all.filter((e) => inFolder(scope, e.id, folder)) : all;
      const budget = { left: PAGE_BUDGET - (scope ? 1 : 0) };
      const pins = await pinsFile.read(pinsSha, budget);
      const missing = indexed((database) => database.missing(entries)) ?? unavailable();
      const complete = () =>
        indexed((database) => database.search(entries, terms, [...pins])) ?? unavailable();
      if (!missing.size) return { items: complete(), next: null };
      // A cold index is hydrated one page per request to stay within the subrequest budget;
      // until the last page, results cover only that page's documents.
      const { end, bodies } = await readPage(entries, cursor, (sha) => missing.has(sha), budget);
      if (bodies.length && indexed((database) => database.put(bodies)) === undefined) unavailable();
      const last = end >= entries.length;
      if (last && !indexed((database) => database.missing(entries))?.size)
        return { items: complete(), next: null };
      const page = entries.slice(cursor, end);
      const items = indexed((database) => database.search(page, terms, [...pins])) ?? unavailable();
      return { items, next: last ? null : end };
    },
    async get(id): Promise<Document> {
      // The tree SHA may be up to TREE_TTL old; saves stay safe because GitHub rejects stale SHAs.
      const { entries, pinsSha } = await tree.read();
      const entry = entries.find((e) => e.id === id);
      const pins = await pinsFile.read(pinsSha);
      if (entry) {
        const { sha } = entry;
        const stored = cached(sha) ?? indexed((database) => database.markdown(sha));
        let markdown: string;
        if (typeof stored === "string") {
          markdown = stored;
          remember(sha, markdown);
        } else {
          markdown = await blob(sha);
          // `null`: indexed by title only, as the body is over INDEX_DOC_BYTES.
          if (stored === undefined) indexed((database) => database.put([{ sha, markdown }]));
        }
        return {
          id,
          markdown,
          title: titleOf(markdown) || id,
          sha,
          ...(pins.has(id) ? { pinned: true } : {}),
        };
      }
      // Not in the snapshot yet (e.g. created externally within the TTL): ask GitHub directly.
      const data = await (await call("/contents/docs/" + id + ".md?ref=" + ref)).json();
      if (data.encoding !== "base64") fail(413, "Document is too large.");
      const markdown = decode(data.content);
      remember(data.sha, markdown);
      indexed((database) => database.put([{ sha: data.sha, markdown }]));
      return {
        id,
        markdown,
        title: titleOf(markdown) || id,
        sha: data.sha,
        ...(pins.has(id) ? { pinned: true } : {}),
      };
    },
    async save(id, markdown, sha, folder): Promise<Document> {
      // Reserve a new UUID first. A failed folder write must never create a duplicate note on retry.
      const prepare =
        !sha && folder && folder !== "root"
          ? () =>
              folders.update((state) =>
                applyFolderChange(state, { type: "move", id, previous: "root", folder }),
              )
          : undefined;
      const bytes = new TextEncoder().encode(markdown);
      const version = await write(
        "docs/" + id + ".md",
        bytes,
        sha,
        (version) => {
          remember(version, markdown);
          // Local and synchronous. A derived-index failure never fails a successful Git commit, and
          // a note over INDEX_DOC_BYTES is stored by title only, so its CPU cost stays bounded.
          indexed((database) => database.put([{ sha: version, markdown }]));
          tree.apply(id, { id, sha: version, size: bytes.length });
        },
        prepare,
      );
      return {
        id,
        markdown,
        title: titleOf(markdown),
        sha: version,
        ...(pinsFile.has(id) ? { pinned: true } : {}),
      };
    },
    async remove(id, sha) {
      const path = "docs/" + id + ".md";
      await enqueueWrite(async () => {
        const r = await call("/contents/" + path, {
          method: "DELETE",
          body: JSON.stringify({
            message: "Delete " + path,
            branch,
            sha,
          }),
        });
        await r.body?.cancel().catch(() => {});
        try {
          await folders.update((state) => {
            delete state.assignments[id];
          });
        } catch {
          // As with pins, a stale ID can never match a new note and the deletion is final.
        }
        if (pinsFile.has(id)) {
          try {
            await pinsFile.update((current) => current.delete(id));
          } catch {
            /* The document is already deleted; stale pin IDs are ignored on read. */
          }
        }
      });
    },
    async pin(id, pinned) {
      const { entries } = await tree.read();
      if (!entries.some((entry) => entry.id === id)) {
        const r = await call("/contents/docs/" + id + ".md?ref=" + ref);
        await r.body?.cancel().catch(() => {});
      }
      await enqueueWrite(async () => {
        await pinsFile.update((current) => {
          const had = current.has(id);
          if (pinned) current.add(id);
          else current.delete(id);
          return had !== pinned;
        });
      });
      return { id, pinned };
    },
    async asset(name) {
      return call("/contents/assets/" + name + "?ref=" + ref, undefined, true);
    },
    async attach(name, bytes) {
      // The docs/ listing cannot change, so the tree snapshot stays valid.
      await write("assets/" + name, bytes);
      return { path: "../assets/" + name };
    },
  };
}
