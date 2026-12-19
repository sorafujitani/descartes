import { titleOf } from "@descartes/shared";
import { Lru } from "../lru.ts";
import { SingleFlight } from "../single-flight.ts";
import { fail } from "../repository.ts";
import type { IndexBlob } from "../search-index.ts";
import type { Entry } from "./tree.ts";
import { graphqlBlobs, type GitHubRequest } from "./client.ts";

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
export const PAGE_DOCS = 200;
const PAGE_BYTES = 256 * 1024;
const CONTENT_BUDGET = 8 * 1024 * 1024;

type PageItem = { index: number; sha: string; body?: Promise<string | undefined> };
export type Budget = { left: number };

/** One set of caches and in-flight reads per notebook. Immutable blobs are keyed by SHA. */
export function documentBlobs(
  repository: string,
  request: GitHubRequest,
  readBlob: (sha: string) => Promise<string>,
  blobSlot: <T>(task: () => Promise<T>) => Promise<T>,
) {
  const titles = new Lru<string, string>(4096);
  // UTF-16 code units approximate the isolate memory held by each string.
  const contents = new Lru<string, string>(1024, CONTENT_BUDGET, (markdown) => markdown.length * 2);
  // `undefined`: GraphQL returned no usable text, so the REST blob endpoint must be used.
  const loading = new SingleFlight<string, string | undefined>();
  const restLoading = new SingleFlight<string, string>();
  // Immutable SHAs that GraphQL cannot serve (binary, truncated or undecidable) go straight to REST.
  const restOnly = new Set<string>();
  function remember(sha: string, markdown: string) {
    titles.set(sha, titleOf(markdown).slice(0, 512));
    if (!contents.has(sha)) contents.set(sha, markdown);
  }
  function cached(sha: string) {
    const markdown = contents.touch(sha);
    if (markdown === undefined) return undefined;
    if (!titles.has(sha)) remember(sha, markdown);
    return markdown;
  }
  function restBlob(sha: string) {
    return restLoading.run(sha, undefined, async () => {
      const markdown = await readBlob(sha);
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
    const planned: PageItem[] = [];
    const seen = new Set<string>();
    const batches: PageItem[][] = [];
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
      const item: PageItem = { index: end, sha };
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
        currentBatch.push(item);
        batchBytes += size;
      }
      planned.push(item);
    }
    if (!planned.length) return { end, bodies: [] };
    for (const batch of batches) loadBatch(batch);
    budget.left -= spent;
    const texts = await Promise.all(
      planned.map(({ body }) => body ?? fail(503, "Search is temporarily unavailable.")),
    );
    // Accept the longest prefix whose REST fallbacks still fit the request budget.
    const bodies: Promise<IndexBlob>[] = [];
    for (const [k, { index, sha }] of planned.entries()) {
      const text = texts[k];
      if (text !== undefined) {
        bodies.push(Promise.resolve({ sha, markdown: text }));
      } else {
        if (budget.left === 0) {
          end = index;
          break;
        }
        budget.left--;
        bodies.push(restBlob(sha).then((markdown) => ({ sha, markdown })));
      }
    }
    if (end === start) fail(503, "Search is temporarily unavailable.");
    return { end, bodies: await Promise.all(bodies) };
  }

  function loadBatch(batch: PageItem[]) {
    const read = blobSlot(() =>
      graphqlBlobs(
        request,
        repository,
        batch.map(({ sha }) => sha),
      ),
    );
    batch.forEach((item, i) => {
      const { sha } = item;
      item.body = loading.run(sha, undefined, async () => {
        const text = (await read)[i];
        if (text !== undefined) remember(sha, text);
        else {
          restOnly.add(sha);
          if (restOnly.size > 4096) {
            const oldest = restOnly.values().next();
            if (!oldest.done) restOnly.delete(oldest.value);
          }
        }
        return text;
      });
    });
  }

  /** One body via the cache, an in-flight GraphQL batch or the REST blob endpoint. */
  async function blob(sha: string) {
    const markdown = cached(sha);
    if (markdown !== undefined) return markdown;
    return (await loading.peek(sha)) ?? restBlob(sha);
  }
  return { titles, remember, cached, blob, readPage };
}
