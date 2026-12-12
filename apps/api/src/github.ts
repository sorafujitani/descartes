import { titleOf, searchTerms, uuid, type Document } from "@descartes/shared";
import { semaphore } from "./concurrency.ts";
import { base64, decode, githubHttp, graphqlBlobs } from "./github-http.ts";
import { Lru } from "./lru.ts";
import { fail, HttpError, type Repository } from "./repository.ts";
import { SearchIndex, treeVersion, type IndexBlob, type IndexStorage } from "./search-index.ts";
import { SingleFlight } from "./single-flight.ts";
import { documentTree, type Entry } from "./tree.ts";
export { fail, HttpError } from "./repository.ts";
export interface Env {
  GITHUB_REPOSITORY: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;
  ACCESS_ISSUER: string;
  ACCESS_AUD: string;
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
// Planning keeps this much budget for unforeseen REST fallbacks, so a page always progresses.
const FALLBACK_RESERVE = 4;
const GRAPHQL_BATCH = 100;
// A batch response never holds more than a page of bodies.
const GRAPHQL_BYTES = 256 * 1024;
// Larger blobs skip GraphQL: they would dominate a batch response and may come back truncated.
const GRAPHQL_BLOB_BYTES = 256 * 1024;
/*
 * CPU, not subrequests, bounds a page on Workers Free: an invocation gets 10 ms of CPU, and NFKC
 * normalization plus FTS5 trigram indexing measured about 18 ms per MB locally. PAGE_BYTES
 * (GitHub's blob sizes) keeps a page's indexing near 4.5 ms, leaving the rest for decoding
 * responses, the tree and the request itself; PAGE_DOCS bounds the per-note overhead of a page of
 * small notes. A page admits its first document whatever its size, so that every page progresses;
 * a body over INDEX_DOC_BYTES (= PAGE_BYTES) is still read for its title, but stored by title
 * only, so it costs no normalization or indexing.
 */
const PAGE_DOCS = 200;
const PAGE_BYTES = 256 * 1024;
// One page per cron run, with the same bounds as a request: a cron invocation has the same CPU
// limit, and a run cut short by limits loses at most that page.
const WARM_BLOBS = PAGE_DOCS;
const CONCURRENCY = 6;
const PRIVACY_TTL = 60_000;
const PRUNE_INTERVAL = 10 * 60_000;
const INDEX_RETRY = 30_000;
const CONTENT_BUDGET = 8 * 1024 * 1024;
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
type Budget = { left: number };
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
  env: Env,
  send: typeof fetch = fetch,
  now = Date.now,
  storage?: NotebookStorage,
): GitHubRepository {
  const { request, call } = githubHttp(env, send);
  const ref = encodeURIComponent(env.GITHUB_BRANCH || "main");
  let indexRetryAt = 0;
  let index: SearchIndex | undefined;
  const backOff = () => {
    indexRetryAt = now() + INDEX_RETRY;
    console.warn(JSON.stringify({ event: "search_index_unavailable", retryMs: INDEX_RETRY }));
    return undefined;
  };
  try {
    if (storage) index = new SearchIndex(storage);
  } catch {
    backOff();
  }
  const indexUsable = () => index !== undefined && now() >= indexRetryAt;
  /** Runs a local index operation; a storage failure only costs what the index would save. */
  function indexed<T>(operation: (index: SearchIndex) => T): T | undefined {
    if (!indexUsable()) return undefined;
    try {
      return operation(index!);
    } catch {
      return backOff();
    }
  }
  const titles = new Lru<string, string>(4096);
  // UTF-16 code units approximate the isolate memory held by each string.
  const contents = new Lru<string, string>(1024, CONTENT_BUDGET, (markdown) => markdown.length * 2);
  const validDocId = new RegExp("^" + uuid + "$");
  const emptyPins: ReadonlySet<string> = new Set();
  const pinnedCache = new Lru<string, ReadonlySet<string>>(64);
  const pinsLoading = new SingleFlight<string, ReadonlySet<string>>();
  let lastPins: ReadonlySet<string> = emptyPins;
  // `undefined`: GraphQL returned no usable text, so the REST blob endpoint must be used.
  const loading = new SingleFlight<string, string | undefined>();
  const restLoading = new SingleFlight<string, string>();
  // Immutable SHAs that GraphQL cannot serve (binary, truncated or undecidable) go straight to REST.
  const restOnly = new Set<string>();
  const blobSlot = semaphore(CONCURRENCY);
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
    env.GITHUB_BRANCH || "main",
    now,
    () => {
      if (now() - prunedAt >= PRUNE_INTERVAL) prune();
    },
    index && {
      load: () => indexed((database) => database.loadTree()),
      save: (snapshot, change) => void indexed((database) => database.saveTree(snapshot, change)),
    },
  );
  const checkingPrivate = new SingleFlight<"repo", void>();
  // Only a confirmed private=true result is reused, and only by reads.
  let privateUntil = -Infinity;
  let writes: Promise<unknown> = Promise.resolve();
  function remember(sha: string, markdown: string) {
    titles.set(sha, titleOf(markdown).slice(0, 512));
    if (!contents.has(sha)) contents.set(sha, markdown);
  }
  function cached(sha: string) {
    const markdown = contents.get(sha);
    if (markdown === undefined) return undefined;
    if (!titles.has(sha)) remember(sha, markdown);
    contents.touch(sha);
    return markdown;
  }
  function parsePins(raw: string, writing = false): Set<string> {
    try {
      const parsed = JSON.parse(raw);
      if (
        !Array.isArray(parsed) ||
        (writing && !parsed.every((id) => typeof id === "string" && validDocId.test(id)))
      )
        throw new Error("Invalid pins");
      return new Set(
        parsed.filter((item): item is string => typeof item === "string" && validDocId.test(item)),
      );
    } catch {
      if (writing) fail(502, "Invalid pins file.");
      return new Set();
    }
  }
  async function readPins(sha?: string, budget?: Budget): Promise<ReadonlySet<string>> {
    if (!sha) {
      lastPins = emptyPins;
      return emptyPins;
    }
    const hit = pinnedCache.get(sha);
    if (hit) {
      lastPins = hit;
      return hit;
    }
    const loaded = await pinsLoading.run(sha, undefined, async () => {
      if (budget) budget.left = Math.max(0, budget.left - 1);
      const data = await blobSlot(async () => (await call("/git/blobs/" + sha)).json());
      if (data.encoding && data.encoding !== "base64") fail(502, "Invalid GitHub blob encoding.");
      const set = parsePins(decode(data.content));
      pinnedCache.set(sha, set);
      return set;
    });
    lastPins = loaded;
    return loaded;
  }
  async function updatePins(mutate: (current: Set<string>) => boolean) {
    let fileSha: string | undefined;
    let current = new Set<string>();
    try {
      const data = await (await call("/contents/docs/pins.json?ref=" + ref)).json();
      if (data.encoding !== "base64" || typeof data.content !== "string" || !data.sha)
        fail(502, "Invalid pins file.");
      current = parsePins(decode(data.content), true);
      fileSha = data.sha;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
    if (!mutate(current)) {
      if (fileSha) pinnedCache.set(fileSha, current);
      lastPins = current;
      return;
    }
    const bytes = new TextEncoder().encode(JSON.stringify([...current].sort()));
    const r = await call("/contents/docs/pins.json", {
      method: "PUT",
      body: JSON.stringify({
        message: "Update docs/pins.json",
        branch: env.GITHUB_BRANCH || "main",
        content: base64(bytes),
        sha: fileSha,
      }),
    });
    const nextSha = (await r.json()).content.sha as string;
    pinnedCache.set(nextSha, current);
    lastPins = current;
  }
  function restBlob(sha: string) {
    return restLoading.run(sha, undefined, async () => {
      const data = await blobSlot(async () => (await call("/git/blobs/" + sha)).json());
      if (data.encoding && data.encoding !== "base64") fail(502, "Invalid GitHub blob encoding.");
      const markdown = decode(data.content);
      remember(sha, markdown);
      return markdown;
    });
  }
  /**
   * Reads the bodies of the entries from `start` on that `needs` selects, and ends the page where
   * the subrequest budget, `maxDocs` or PAGE_BYTES would be exceeded. Bodies are returned once per
   * SHA in tree order.
   */
  async function readPage(
    entries: Entry[],
    start: number,
    needs: (sha: string) => boolean,
    budget: Budget,
    maxDocs = PAGE_DOCS,
  ): Promise<{ end: number; bodies: IndexBlob[] }> {
    const planned: { index: number; sha: string; body?: Promise<string | undefined> }[] = [];
    const seen = new Set<string>();
    const batches: string[][] = [];
    let batchBytes = 0,
      spent = 0,
      pageBytes = 0,
      end = start;
    for (; end < entries.length; end++) {
      const entry = entries[end];
      if (entry === undefined) break;
      const { sha, size = 0 } = entry;
      if (seen.has(sha) || !needs(sha)) continue;
      if (planned.length >= maxDocs || (planned.length && pageBytes + size > PAGE_BYTES)) break;
      const markdown = contents.get(sha);
      const running =
        markdown === undefined ? (loading.peek(sha) ?? restLoading.peek(sha)) : undefined;
      const rest =
        !running && markdown === undefined && (restOnly.has(sha) || size > GRAPHQL_BLOB_BYTES);
      const lastBatch = batches.at(-1);
      const batch =
        !running &&
        markdown === undefined &&
        !rest &&
        (!lastBatch || lastBatch.length === GRAPHQL_BATCH || batchBytes + size > GRAPHQL_BYTES);
      const cost = spent + Number(rest) + Number(batch);
      if (cost + FALLBACK_RESERVE > budget.left) break;
      seen.add(sha);
      pageBytes += size;
      spent = cost;
      const item: (typeof planned)[number] = { index: end, sha };
      if (markdown !== undefined) item.body = Promise.resolve(cached(sha));
      else if (running) item.body = running;
      else if (rest) item.body = restBlob(sha);
      else {
        if (batch) {
          batches.push([]);
          batchBytes = 0;
        }
        const currentBatch = batches.at(-1);
        if (currentBatch === undefined) fail(503, "Search is temporarily unavailable.");
        currentBatch.push(sha);
        batchBytes += size;
      }
      planned.push(item);
    }
    if (!planned.length) return { end, bodies: [] };
    for (const shas of batches) {
      const read = blobSlot(() => graphqlBlobs(request, env.GITHUB_REPOSITORY, shas));
      shas.forEach((sha, i) => {
        // Callers observe the shared promise through peek(); this handle only keeps it registered.
        loading
          .run(sha, undefined, () =>
            read.then((texts) => {
              const text = texts[i];
              if (text === undefined) {
                restOnly.add(sha);
                if (restOnly.size > 4096) {
                  const oldest = restOnly.values().next();
                  if (!oldest.done) restOnly.delete(oldest.value);
                }
              } else remember(sha, text);
              return text;
            }),
          )
          .catch(() => {});
      });
    }
    for (const item of planned) {
      if (item.body === undefined) {
        const pending = loading.peek(item.sha);
        if (pending !== undefined) item.body = pending;
      }
    }
    budget.left -= spent;
    const texts = await Promise.all(planned.map((item) => item.body));
    // Now that GraphQL's fallbacks are known, accept the longest prefix whose REST reads fit.
    const accepted: IndexBlob[] = [];
    const fallbacks: number[] = [];
    let cost = 0;
    for (const [k, item] of planned.entries()) {
      const text = texts[k];
      const next = cost + Number(text === undefined);
      if (next > budget.left) {
        end = item.index;
        break;
      }
      cost = next;
      if (text === undefined) fallbacks.push(accepted.length);
      accepted.push({ sha: item.sha, markdown: text ?? "" });
    }
    // Only reachable when an earlier read in the same request already spent the budget.
    if (end === start) fail(503, "Search is temporarily unavailable.");
    budget.left -= cost;
    const restored = await Promise.all(
      fallbacks.map((k) => {
        const item = accepted[k];
        if (item === undefined) fail(503, "Search is temporarily unavailable.");
        return restBlob(item.sha);
      }),
    );
    fallbacks.forEach((k, i) => {
      const item = accepted[k];
      const markdown = restored[i];
      if (item === undefined || markdown === undefined)
        fail(503, "Search is temporarily unavailable.");
      accepted[k] = { sha: item.sha, markdown };
    });
    return { end, bodies: accepted };
  }
  /** One body via the cache, an in-flight GraphQL batch or the REST blob endpoint. */
  async function blob(sha: string) {
    const markdown = cached(sha);
    if (markdown !== undefined) return markdown;
    return (await loading.peek(sha)) ?? restBlob(sha);
  }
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
  ): Promise<string> {
    const result = enqueueWrite(async () => {
      const r = await call("/contents/" + path, {
        method: "PUT",
        body: JSON.stringify({
          message: "Save " + path,
          branch: env.GITHUB_BRANCH || "main",
          content: base64(bytes),
          sha,
        }),
      });
      const version = (await r.json()).content.sha as string;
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
      const pins = await readPins(pinsSha, budget);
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
    async search(query, cursor = 0) {
      const terms = searchTerms(query);
      if (!terms.length) return { items: [], next: null };
      // Scanning GitHub blobs instead is too slow and too expensive in subrequests to be a
      // useful fallback, so an unusable index is reported rather than hidden.
      const unavailable: () => never = () => fail(503, "検索インデックスを利用できません。");
      if (!indexUsable()) unavailable();
      const { entries, pinsSha } = await tree.read();
      const budget = { left: PAGE_BUDGET };
      const pins = await readPins(pinsSha, budget);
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
      const pins = await readPins(pinsSha);
      if (entry) {
        const { sha } = entry;
        const stored = cached(sha) ?? indexed((database) => database.markdown(sha));
        let markdown: string;
        if (typeof stored === "string") remember(sha, (markdown = stored));
        else {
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
    async save(id, markdown, sha): Promise<Document> {
      const bytes = new TextEncoder().encode(markdown);
      const version = await write("docs/" + id + ".md", bytes, sha, (version) => {
        remember(version, markdown);
        // Local and synchronous. A derived-index failure never fails a successful Git commit, and
        // a note over INDEX_DOC_BYTES is stored by title only, so its CPU cost stays bounded.
        indexed((database) => database.put([{ sha: version, markdown }]));
        tree.apply(id, { id, sha: version, size: bytes.length });
      });
      return {
        id,
        markdown,
        title: titleOf(markdown),
        sha: version,
        ...(lastPins.has(id) ? { pinned: true } : {}),
      };
    },
    async remove(id, sha) {
      const path = "docs/" + id + ".md";
      await enqueueWrite(async () => {
        const r = await call("/contents/" + path, {
          method: "DELETE",
          body: JSON.stringify({
            message: "Delete " + path,
            branch: env.GITHUB_BRANCH || "main",
            sha,
          }),
        });
        await r.body?.cancel().catch(() => {});
        if (lastPins.has(id)) {
          try {
            await updatePins((current) => current.delete(id));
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
        await updatePins((current) => {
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
