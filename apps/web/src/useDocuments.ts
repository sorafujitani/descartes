import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { messageOf, type client, type Summary } from "@descartes/shared";

const cacheKey = "noteList";
/** Returning to the tab refreshes at most this often; opening the app always refreshes. */
const REFRESH_INTERVAL = 30_000;
type Cached = { etag?: string; docs: Summary[] };
const byOrder = (rows: Summary[]) =>
  rows.sort(
    (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.title.localeCompare(b.title),
  );
const summaryOf = (doc: Summary): Summary =>
  doc.pinned ? { id: doc.id, title: doc.title, pinned: true } : { id: doc.id, title: doc.title };

/** The last complete list (titles only), shown at once while the current one loads. */
function readCache(): Cached | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(cacheKey) ?? "null");
    if (!Array.isArray(value?.docs)) return undefined;
    const docs = value.docs
      .filter(
        (doc: unknown): doc is Summary =>
          typeof (doc as Summary)?.id === "string" && typeof (doc as Summary)?.title === "string",
      )
      .map((doc: Summary) => summaryOf(doc));
    return { etag: typeof value.etag === "string" ? value.etag : undefined, docs };
  } catch {
    return undefined;
  }
}
function writeCache(value: Cached) {
  try {
    localStorage.setItem(cacheKey, JSON.stringify(value));
  } catch {
    /* Storage may be unavailable or full; the cache is only a head start. */
  }
}

export function useDocuments(api: ReturnType<typeof client>) {
  const [initial] = useState(readCache);
  const [docs, setDocs] = useState<Summary[]>(() => initial?.docs ?? []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const cached = useRef(initial);
  const local = useRef(new Map<string, Summary | null>());
  const docsRef = useRef(docs);
  useLayoutEffect(() => {
    docsRef.current = docs;
  }, [docs]);
  const upsert = useCallback((doc: Summary) => {
    const existing = docsRef.current.find((row) => row.id === doc.id);
    const next = summaryOf({
      id: doc.id,
      title: doc.title,
      pinned: doc.pinned ?? existing?.pinned ?? false,
    });
    local.current.set(doc.id, next);
    setRevision((value) => value + 1);
    setDocs((rows) => byOrder([...rows.filter((row) => row.id !== doc.id), next]));
  }, []);
  const setPinned = useCallback((id: string, pinned: boolean, fallbackTitle?: string) => {
    const existing = docsRef.current.find((row) => row.id === id);
    const title = existing?.title ?? fallbackTitle;
    if (title === undefined) return;
    const next = summaryOf({ id, title, pinned });
    local.current.set(id, next);
    setDocs((rows) => byOrder([...rows.filter((row) => row.id !== id), next]));
    if (cached.current) {
      const cachedDoc = cached.current.docs.find((doc) => doc.id === id);
      if (cachedDoc) {
        cached.current = {
          docs: byOrder([
            ...cached.current.docs.filter((doc) => doc.id !== id),
            summaryOf({ id, title: cachedDoc.title, pinned }),
          ]),
        };
        writeCache(cached.current);
      }
    }
    setRevision((value) => value + 1);
  }, []);
  const remove = useCallback((id: string) => {
    local.current.set(id, null);
    setDocs((rows) => rows.filter((row) => row.id !== id));
    if (cached.current?.docs.some((doc) => doc.id === id)) {
      cached.current = { docs: cached.current.docs.filter((doc) => doc.id !== id) };
      writeCache(cached.current);
    }
    setRevision((value) => value + 1);
  }, []);
  useEffect(() => {
    let controller: AbortController | undefined;
    let refreshedAt = -Infinity;
    async function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      refreshedAt = Date.now();
      local.current.clear();
      setLoading(true);
      setError("");
      // Only a list whose cache was written by this effect matches the rows on screen.
      const seen: { etag?: string } = cached.current?.etag ? { etag: cached.current.etag } : {};
      const collected = new Map<string, Summary>();
      let received = false;
      try {
        for await (const page of api.pages(request.signal, seen)) {
          if (request.signal.aborted) return;
          received = true;
          for (const doc of page) collected.set(doc.id, summaryOf(doc));
          // A write completing during a slow refresh must win over its old title page.
          const merged = new Map(collected);
          for (const [id, doc] of local.current)
            if (doc) merged.set(id, doc);
            else merged.delete(id);
          setDocs(byOrder([...merged.values()]));
        }
        if (request.signal.aborted) return;
        if (received) {
          // A pre-write response may carry an older title, pin state or deleted item with its old ETag.
          for (const [id, doc] of local.current) {
            if (!doc) {
              if (collected.delete(id)) delete seen.etag;
            } else {
              const previous = collected.get(id);
              if (
                !previous ||
                previous.title !== doc.title ||
                Boolean(previous.pinned) !== Boolean(doc.pinned)
              ) {
                collected.set(id, doc);
                delete seen.etag;
              }
            }
          }
          cached.current = { ...seen, docs: byOrder([...collected.values()]) };
          writeCache(cached.current);
        }
        setRevision((value) => value + 1);
      } catch (error) {
        if (!request.signal.aborted) setError(messageOf(error));
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }
    void refresh();
    const visible = () => {
      if (document.visibilityState === "visible" && Date.now() - refreshedAt >= REFRESH_INTERVAL)
        void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller?.abort();
      document.removeEventListener("visibilitychange", visible);
    };
  }, [api]);
  return { docs, loading, error, revision, upsert, setPinned, remove };
}
