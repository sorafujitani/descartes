import { uuid } from "@descartes/shared";
import { Lru } from "../lru.ts";
import { SingleFlight } from "../single-flight.ts";
import { fail, HttpError } from "../repository.ts";
import { decode, putContent, type GitHubCall } from "./client.ts";
import type { Budget } from "./blobs.ts";

/** Cache immutable pin snapshots. Mutations always start from the latest branch contents. */
export function pinFile(
  call: GitHubCall,
  branch: string,
  readBlob: (sha: string) => Promise<string>,
) {
  const ref = encodeURIComponent(branch);
  const validDocId = new RegExp("^" + uuid + "$");
  const emptyPins: ReadonlySet<string> = new Set();
  const pinnedCache = new Lru<string, ReadonlySet<string>>(64);
  const pinsLoading = new SingleFlight<string, ReadonlySet<string>>();
  let lastPins: ReadonlySet<string> = emptyPins;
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
      const set = parsePins(await readBlob(sha));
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
    const nextSha = await putContent(
      call,
      branch,
      "docs/pins.json",
      "Update docs/pins.json",
      bytes,
      fileSha,
    );
    pinnedCache.set(nextSha, current);
    lastPins = current;
  }
  return { read: readPins, update: updatePins, has: (id: string) => lastPins.has(id) };
}
