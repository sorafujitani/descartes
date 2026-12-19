import { SearchIndex, type IndexStorage } from "../search-index.ts";

const RETRY_MS = 30_000;

/** A failed derived index must never turn a successful GitHub write into a failed save. */
export function indexAccess(storage: IndexStorage | undefined, now: () => number) {
  let index: SearchIndex | undefined;
  let retryAt = -Infinity;

  function indexed<T>(operation: (index: SearchIndex) => T): T | undefined {
    if (!storage || now() < retryAt) return undefined;
    try {
      index ??= new SearchIndex(storage);
      return operation(index);
    } catch {
      retryAt = now() + RETRY_MS;
      console.warn(JSON.stringify({ event: "search_index_unavailable", retryMs: RETRY_MS }));
      return undefined;
    }
  }

  const indexUsable = () => indexed(() => true) === true;
  // Initialize the schema once, retrying a failed open on demand after the backoff.
  indexUsable();
  return { indexed, indexUsable };
}
