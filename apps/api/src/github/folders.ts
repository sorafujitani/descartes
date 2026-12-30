import { emptyFolders, type Folders } from "@descartes/shared";
import { parseFolders } from "../folders.ts";
import { fail, HttpError } from "../repository.ts";
import { decode, putContent, type GitHubCall } from "./client.ts";

const path = "docs/folders.json";

export function folderFile(call: GitHubCall, branch: string) {
  async function read(): Promise<{ state: Folders; sha?: string }> {
    try {
      const data = await (
        await call("/contents/" + path + "?ref=" + encodeURIComponent(branch))
      ).json();
      if (
        data.encoding !== "base64" ||
        typeof data.content !== "string" ||
        typeof data.sha !== "string" ||
        !/^[a-f0-9]{40}$/.test(data.sha)
      )
        fail(502, "Invalid folders file.");
      return { state: parseFolders(decode(data.content)), sha: data.sha };
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return { state: emptyFolders() };
      throw error;
    }
  }
  // Always read inside the same branch write queue as note saves and pins.
  async function update(change: (state: Folders) => void) {
    const { state, sha } = await read();
    const before = JSON.stringify(state);
    change(state);
    const after = JSON.stringify(state);
    if (after !== before) {
      const bytes = new TextEncoder().encode(after);
      if (bytes.length > 1024 * 1024) fail(413, "フォルダ情報のサイズが上限を超えました。");
      await putContent(call, branch, path, "Update folders", bytes, sha);
    }
    return state;
  }
  return { read: async () => (await read()).state, update };
}
