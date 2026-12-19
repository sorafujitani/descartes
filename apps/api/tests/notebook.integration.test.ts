import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { source, startWorker } from "./workerd.ts";

// Cross a real RPC boundary without credentials or outbound requests.
const worker = `
import { DurableObject } from "cloudflare:workers";
import { notebookFor } from ${JSON.stringify(source("../src/notebook.ts"))};
import { fail } from ${JSON.stringify(source("../src/repository.ts"))};
import { createApi } from ${JSON.stringify(source("../src/routes.ts"))};

export class Fixture extends DurableObject {
  async privateOnly() {}
  async list() { throw Object.assign(new Error("private detail"), { status: 500 }); }
  async remove() { fail(409, "Version conflict."); }
}
export default createApi((_req, env) => notebookFor({
  NOTEBOOK: env.NOTEBOOK,
  GITHUB_REPOSITORY: "test/notes",
  GITHUB_BRANCH: "main",
  GITHUB_TOKEN: "fixture",
}));`;

test("workerd RPC preserves public conflicts and hides unexpected errors", async () => {
  const mf = await startWorker(worker, "NOTEBOOK", "Fixture");
  try {
    const url = "https://app.test/api/docs";
    const conflict = await mf.dispatchFetch(url + "/" + crypto.randomUUID(), {
      method: "DELETE",
      headers: { "X-Descartes-Write": "1" },
      body: JSON.stringify({ sha: "1".repeat(40) }),
    });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "Version conflict." });

    const failure = await mf.dispatchFetch(url);
    assert.equal(failure.status, 502);
    assert.deepEqual(await failure.json(), { error: "Request failed." });
  } finally {
    await mf.dispose();
  }
}, 30_000);
