import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { build } from "vite";

export const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ENTRY = "virtual:test-worker";
/** Bundles the TypeScript sources into one module workerd can run. */
async function bundle(worker: string) {
  const output = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "test-worker",
        resolveId: (id) => (id === ENTRY ? "\0" + ENTRY : undefined),
        load: (id) => (id === "\0" + ENTRY ? worker : undefined),
      },
    ],
    build: {
      write: false,
      minify: false,
      rolldownOptions: {
        input: ENTRY,
        external: ["cloudflare:workers"],
        preserveEntrySignatures: "strict",
        output: { format: "es" },
      },
    },
  });
  const [result] = Array.isArray(output) ? output : [output];
  if (!("output" in result)) throw new Error("Unexpected build result.");
  return result.output[0].code;
}

export async function startWorker(worker: string, binding: string, exportName: string) {
  return new Miniflare({
    enableDevRegistry: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: "api-test",
          compatibilityDate: "2026-05-01",
          env: { [binding]: { type: "durable-object", worker: "api-test", exportName } },
          exports: { [exportName]: { type: "durable-object", storage: "sqlite" } },
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: await bundle(worker) } },
          },
        },
      },
    ],
  });
}
