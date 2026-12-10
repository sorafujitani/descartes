import { uuid } from "@descartes/shared";
import { HttpError, fail } from "./repository.ts";
import type { GitHubCall } from "./github-http.ts";
import type { IndexEntry, TreeSnapshot } from "./search-index.ts";
import { SingleFlight } from "./single-flight.ts";

/** A document of the current tree; `size` is the blob size in bytes when GitHub reports it. */
export type Entry = IndexEntry;
export type { TreeSnapshot };
const docPath = new RegExp("^docs/(" + uuid + ")\\.md$");
const TREE_TTL = 15_000;
/** Keeps the published listing across Durable Object evictions, so it can still be revalidated. */
export interface TreeStore {
  /** A stored listing with the ETag that still describes it; anything else is not a base. */
  load(): TreeSnapshot | undefined;
  /**
   * Receives every published listing except 304 revalidations, in order. `change` marks an
   * in-place update of `base` at one id, so only that row needs writing.
   */
  save(snapshot: TreeSnapshot, change?: { base: Entry[]; id: string }): void;
}

/**
 * Sorted documents of the branch's docs/ subtree, revalidated by ETag after a short TTL.
 * `invalidate` and `apply` bump a generation so reads started before a write never publish
 * their stale tree.
 */
export function documentTree(
  call: GitHubCall,
  branch: string,
  now: () => number,
  /** Runs after a full (non-304) listing that is still current has been published and stored. */
  fetched: (entries: Entry[]) => void,
  persisted?: TreeStore,
) {
  // Only the docs subtree is listed, so screenshots in assets/ can never make the tree truncate.
  const docsTree = "/git/trees/" + encodeURIComponent(branch + ":docs");
  let tree: { entries: Entry[]; etag?: string; expires: number } | undefined;
  let generation = 0;
  // The stored snapshot predates this adapter, so it is only a revalidation base, and only once:
  // after a write it is never consulted again.
  let restore = persisted !== undefined;
  const loading = new SingleFlight<"tree", Entry[], number>();
  return {
    invalidate() {
      generation++;
      tree = undefined;
      restore = false;
    },
    /**
     * Applies a write this adapter has just committed (`entry` null: removed), without listing
     * the tree again. The ETag is dropped: it describes the listing before the write, and a tree
     * reverted to that listing would answer it with a 304 that brings the write back. Without
     * one, the next revalidation after the TTL is a full read.
     */
    apply(id: string, entry: Entry | null) {
      generation++;
      restore = false;
      if (!tree) return;
      const base = tree.entries;
      const entries = base.filter((e) => e.id !== id);
      if (entry) {
        const at = entries.findIndex((e) => e.id.localeCompare(id) > 0);
        entries.splice(at < 0 ? entries.length : at, 0, entry);
      }
      // Other documents may still change externally, so the TTL is not extended.
      tree = { entries, expires: tree.expires };
      persisted?.save({ entries }, { base, id });
    },
    async read(): Promise<Entry[]> {
      if (tree && tree.expires > now()) return tree.entries;
      const version = generation;
      return loading.run("tree", version, async () => {
        let previous: { entries: Entry[]; etag?: string } | undefined = tree;
        if (!previous && restore && persisted) {
          restore = false;
          try {
            previous = persisted.load();
          } catch {
            previous = undefined;
          }
        }
        let response: Response | undefined;
        try {
          response = await call(docsTree, {
            headers: previous?.etag ? { "If-None-Match": previous.etag } : {},
          });
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 404) throw error;
          // A missing branch and a branch without docs/ both 404; only the latter is an empty notebook.
          await call("/git/trees/" + encodeURIComponent(branch));
        }
        const notModified = response?.status === 304 && previous !== undefined;
        let entries: Entry[];
        if (notModified) entries = previous!.entries;
        else {
          const data = response ? await response.json() : { tree: [] };
          if (data.truncated) fail(503, "Repository tree is too large.");
          entries = [];
          for (const f of data.tree as {
            path: string;
            sha: string;
            type: string;
            size?: number;
          }[]) {
            const id = f.type === "blob" && docPath.exec("docs/" + f.path)?.[1];
            if (id) entries.push({ id, sha: f.sha, size: f.size });
          }
          entries.sort((a, b) => a.id.localeCompare(b.id));
        }
        if (version === generation) {
          const etag = response?.headers.get("ETag") ?? (notModified ? previous?.etag : undefined);
          tree = { entries, etag, expires: now() + TREE_TTL };
          // After a 304 the listing is the one already stored.
          if (!notModified) {
            persisted?.save({ etag, entries });
            fetched(entries);
          }
        }
        return entries;
      });
    },
  };
}
