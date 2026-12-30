import type { FolderChange } from "@descartes/shared";
import { DurableObject } from "cloudflare:workers";
import { github, type GitHubEnv, type GitHubRepository } from "./github.ts";
import type { AccessEnv } from "./auth.ts";
import { fail, HttpError } from "./repository.ts";

/**
 * One object per notebook scope: tree/title/content caches outlive Worker isolates, and the
 * adapter's write queue serializes every Contents API write to the branch, not just one isolate's.
 * The cron warm runs here too, so it reuses and refreshes the same caches and prune schedule.
 * The object's SQLite storage holds the search index, the tree snapshot and the last complete
 * warm across evictions.
 */
export class Notebook extends DurableObject<GitHubEnv> implements GitHubRepository {
  #store?: GitHubRepository;
  get #repository() {
    return (this.#store ??= github(this.env, fetch, Date.now, this.ctx.storage));
  }
  privateOnly(options?: { fresh?: boolean }) {
    return this.#repository.privateOnly(options);
  }
  list(cursor: number) {
    return this.#repository.list(cursor);
  }
  folders() {
    return this.#repository.folders();
  }
  changeFolder(change: FolderChange) {
    return this.#repository.changeFolder(change);
  }
  search(query: string, cursor?: number, folder?: string) {
    return this.#repository.search(query, cursor, folder);
  }
  get(id: string) {
    return this.#repository.get(id);
  }
  save(id: string, markdown: string, sha?: string, folder?: string) {
    return this.#repository.save(id, markdown, sha, folder);
  }
  remove(id: string, sha: string) {
    return this.#repository.remove(id, sha);
  }
  pin(id: string, pinned: boolean) {
    return this.#repository.pin(id, pinned);
  }
  asset(name: string) {
    return this.#repository.asset(name);
  }
  attach(name: string, bytes: Uint8Array) {
    return this.#repository.attach(name, bytes);
  }
  warm(blobBudget?: number) {
    return this.#repository.warm(blobBudget);
  }
}

/** The subset of DurableObjectNamespace used here; tests substitute a fake. */
export type NotebookId = { readonly __notebookId: unique symbol };
export interface NotebookNamespace {
  idFromName(name: string): NotebookId;
  get(id: NotebookId): GitHubRepository;
}
export type WorkerEnv = GitHubEnv & AccessEnv & { NOTEBOOK?: NotebookNamespace };

// Credentials are part of the scope so token rotation never reuses an old object,
// but only a digest reaches the object name.
async function scopeOf(env: GitHubEnv) {
  const scope = JSON.stringify([env.GITHUB_REPOSITORY, env.GITHUB_BRANCH, env.GITHUB_TOKEN]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// RPC rebuilds thrown errors without their class; restore the status set by fail().
async function relay<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Error && error.name === HttpError.rpcName && "status" in error) {
      const { status } = error;
      if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599)
        throw new HttpError(status, error.message);
    }
    throw error;
  }
}

export async function notebookFor(env: WorkerEnv): Promise<GitHubRepository> {
  if (!env.NOTEBOOK) fail(503, "Document repository not configured.");
  const stub = env.NOTEBOOK.get(env.NOTEBOOK.idFromName(await scopeOf(env)));
  return {
    privateOnly: (options) => relay(() => stub.privateOnly(options)),
    list: (cursor) => relay(() => stub.list(cursor)),
    folders: () => relay(() => stub.folders()),
    changeFolder: (change) => relay(() => stub.changeFolder(change)),
    search: (query, cursor, folder) => relay(() => stub.search(query, cursor, folder)),
    get: (id) => relay(() => stub.get(id)),
    save: (id, markdown, sha, folder) => relay(() => stub.save(id, markdown, sha, folder)),
    remove: (id, sha) => relay(() => stub.remove(id, sha)),
    pin: (id, pinned) => relay(() => stub.pin(id, pinned)),
    asset: (name) => relay(() => stub.asset(name)),
    attach: (name, bytes) => relay(() => stub.attach(name, bytes)),
    warm: (blobBudget) => relay(() => stub.warm(blobBudget)),
  };
}
