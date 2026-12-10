// Measures the shared Hono routes without a listener, network, or external storage.
import assert from "node:assert/strict";
import { runnerImport } from "vite-plus";

const { module } = await runnerImport("./apps/api/src/routes.ts", { configFile: false });
const id = "00000000-0000-0000-0000-000000000001";
const sha = "a".repeat(40);
const markdown = "# Benchmark\n" + "Sample content.\n".repeat(60);
const doc = { id, sha, markdown, title: "Benchmark" };
const list = { items: Array.from({ length: 32 }, () => ({ id, title: doc.title })), next: null };
const search = {
  items: [{ id, title: doc.title, snippet: "Sample content.", score: 1 }],
  next: null,
};
const store = {
  async privateOnly() {},
  async list() {
    return list;
  },
  async search() {
    return search;
  },
  async get() {
    return doc;
  },
  async save() {
    return doc;
  },
};
const app = module.createApi(() => store, { report: () => {} });
const request = (path, init) => app.fetch(new Request(`http://localhost/api/${path}`, init));
const first = await request("docs");
assert.equal(first.status, 200);
const etag = first.headers.get("etag");
assert.ok(etag);
await first.text();

const cases = [
  ["list304", "docs", { headers: { "If-None-Match": etag } }, 304],
  ["read200", `docs/${id}`, undefined, 200],
  ["search200", "search?q=Benchmark", undefined, 200],
  [
    "save200",
    `docs/${id}`,
    {
      method: "PUT",
      headers: { "X-Descartes-Write": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ markdown, sha }),
    },
    200,
  ],
  ["notFound404", "docs/invalid", undefined, 404],
];
const warmup = 2000;
const iterations = 8000;
const microsecondsPerRequest = {};
for (const [name, path, init, status] of cases) {
  const hit = async () => {
    const response = await request(path, init);
    assert.equal(response.status, status);
    await response.text();
  };
  for (let i = 0; i < warmup; i++) await hit();
  const start = performance.now();
  for (let i = 0; i < iterations; i++) await hit();
  microsecondsPerRequest[name] = ((performance.now() - start) * 1000) / iterations;
}
console.log(JSON.stringify({ warmup, iterations, microsecondsPerRequest }));
