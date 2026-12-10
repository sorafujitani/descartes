import { uuid, type Document } from "@descartes/shared";

/**
 * Recently opened notes kept on this device, so they show at once while the server confirms them.
 * Each note has its own key, so saving one rewrites only that note. localStorage is synchronous and
 * small (WebKit allows about 5 MB of UTF-16 per origin, shared with the title list), so only the
 * most recently used notes are kept within a fixed budget, and very large notes are not kept.
 * Sizes are in UTF-16 code units, the unit storage quotas are charged in (2 bytes each).
 */
const indexKey = "noteCache";
const prefix = "note:";
const MAX_NOTES = 20;
const MAX_TOTAL = 1024 * 1024;
const MAX_NOTE = 128 * 1024;
const validId = new RegExp("^" + uuid + "$");
const validSha = /^[0-9a-f]{40}$/;
/** Newest first; `size` is the stored length, so the budget is known without reading notes. */
type Entry = { id: string; size: number };

function isDocument(value: unknown): value is Document {
  const doc = value as Document;
  return (
    typeof doc?.id === "string" &&
    validId.test(doc.id) &&
    typeof doc.title === "string" &&
    typeof doc.markdown === "string" &&
    typeof doc.sha === "string" &&
    validSha.test(doc.sha)
  );
}
function readIndex(): Entry[] {
  try {
    const value = JSON.parse(localStorage.getItem(indexKey) ?? "[]");
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.filter((entry: Entry): entry is Entry => {
      if (
        typeof entry?.id !== "string" ||
        !validId.test(entry.id) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size <= 0 ||
        seen.has(entry.id)
      )
        return false;
      seen.add(entry.id);
      return true;
    });
  } catch {
    return [];
  }
}
/** Writes the index and removes every stored note it does not list (also ones orphaned earlier). */
function keep(index: Entry[]) {
  const ids = new Set(index.map((entry) => entry.id));
  const stale: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix) && !ids.has(key.slice(prefix.length))) stale.push(key);
  }
  for (const key of stale) localStorage.removeItem(key);
  localStorage.setItem(indexKey, JSON.stringify(index));
}

/** The stored copy of a note, or nothing when it is missing or invalid. */
export function cachedNote(id: string): Document | undefined {
  try {
    if (!validId.test(id) || !readIndex().some((entry) => entry.id === id)) return undefined;
    const value: unknown = JSON.parse(localStorage.getItem(prefix + id) ?? "null");
    if (!isDocument(value) || value.id !== id || value.markdown.length > MAX_NOTE) return undefined;
    return { id: value.id, title: value.title, markdown: value.markdown, sha: value.sha };
  } catch {
    return undefined;
  }
}

/** Stores the server's current version of a note as the most recently used one. */
export function cacheNote(doc: Document) {
  if (!isDocument(doc)) return;
  const others = readIndex().filter((entry) => entry.id !== doc.id);
  try {
    const value = JSON.stringify({
      id: doc.id,
      title: doc.title,
      markdown: doc.markdown,
      sha: doc.sha,
    });
    if (value.length > MAX_NOTE) {
      // An older copy must not be served instead.
      keep(others);
      return;
    }
    const index = [{ id: doc.id, size: value.length }];
    let total = value.length;
    for (const entry of others) {
      if (index.length >= MAX_NOTES || total + entry.size > MAX_TOTAL) break;
      index.push(entry);
      total += entry.size;
    }
    // Evict first, so the new copy can use the space.
    keep(index.slice(1));
    localStorage.setItem(prefix + doc.id, value);
    localStorage.setItem(indexKey, JSON.stringify(index));
  } catch {
    // Storage may be unavailable or full; the cache is only a head start.
    uncacheNote(doc.id);
  }
}

export function uncacheNote(id: string) {
  try {
    keep(readIndex().filter((entry) => entry.id !== id));
  } catch {
    /* Storage may be unavailable; an unlisted copy is never read. */
  }
}
