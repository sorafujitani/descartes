// Separate entrypoint: no secrets, GitHub access, or persistent storage.
import {
  emptyFolders,
  inFolder,
  titleOf,
  matchDocument,
  rankResults,
  searchTerms,
  type Document,
  type SearchResult,
} from "@descartes/shared";
import { applyFolderChange } from "../src/folders.ts";
import { fail, type Repository } from "../src/repository.ts";
import { createApi } from "../src/routes.ts";
export function memoryStore(): Repository {
  const folders = emptyFolders();
  const docs = new Map<string, Document>(),
    pins = new Set<string>(),
    images = new Map<string, Uint8Array<ArrayBuffer>>();
  const withPin = <T extends { id: string }>(item: T): T =>
    pins.has(item.id) ? { ...item, pinned: true } : item;
  return {
    // The demo has no remote repository, so every check passes, fresh or not.
    async privateOnly(_options?: { fresh?: boolean }) {},
    async list(cursor) {
      // Like the GitHub adapter with known titles: the whole list in one page.
      const items = Array.from(docs.values(), ({ id, title }) => withPin({ id, title }));
      return { items: items.slice(cursor), next: null };
    },
    async folders() {
      return structuredClone(folders);
    },
    async changeFolder(change) {
      if (change.type === "move" && !docs.has(change.id)) fail(404, "Not found.");
      applyFolderChange(folders, change);
      return structuredClone(folders);
    },
    async search(query, cursor = 0, folder) {
      const terms = searchTerms(query);
      const scoped = [...docs.values()].filter((doc) => inFolder(folders, doc.id, folder));
      const page = scoped.slice(cursor, cursor + 32);
      return {
        items: rankResults(
          page
            .map((doc) => matchDocument(doc.id, doc.title, doc.markdown, terms, pins.has(doc.id)))
            .filter((result): result is SearchResult => result !== undefined),
        ),
        next: cursor + page.length < scoped.length ? cursor + page.length : null,
      };
    },
    async get(id) {
      const doc = docs.get(id) ?? fail(404, "Not found.");
      return withPin(doc);
    },
    async save(id, markdown, sha, folder) {
      if (docs.get(id)?.sha !== sha)
        fail(409, "保存が競合しました。下書きをコピーして最新版を開いてください。");
      const version = Array.from(crypto.getRandomValues(new Uint8Array(20)), (x) =>
        x.toString(16).padStart(2, "0"),
      ).join("");
      const doc = { id, markdown, title: titleOf(markdown), sha: version };
      if (!sha && folder)
        applyFolderChange(folders, { type: "move", id, previous: "root", folder });
      docs.set(id, doc);
      return withPin(doc);
    },
    async remove(id, sha) {
      const current = docs.get(id) ?? fail(404, "Not found.");
      if (current.sha !== sha)
        fail(409, "ノートが更新されています。開き直してから削除してください。");
      docs.delete(id);
      delete folders.assignments[id];
      pins.delete(id);
    },
    async pin(id, pinned) {
      if (!docs.has(id)) fail(404, "Not found.");
      if (pinned) pins.add(id);
      else pins.delete(id);
      return { id, pinned };
    },
    async asset(name) {
      return new Response(images.get(name) ?? fail(404, "Not found."));
    },
    async attach(name, bytes) {
      images.set(name, new Uint8Array(bytes));
      return { path: "../assets/" + name };
    },
  };
}
const store = memoryStore();
export default createApi((req) => {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(req.url).hostname))
    fail(403, "Demo is available only on loopback.");
  return store;
});
